/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { Devs } from "@utils/constants";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import { Channel, Message, VoiceState } from "@vencord/discord-types";
import {
    ChannelStore,
    Constants,
    EmojiStore,
    GuildMemberStore,
    GuildRoleStore,
    RestAPI,
    SelectedChannelStore,
    SelectedGuildStore,
    UserStore,
    VoiceStateStore
} from "@webpack/common";

const logger = new Logger("DiscordIslandBridge");

const DEFAULT_ROOM_CHANNEL_IDS = [
    "1553717469800304761",
    "1553717472065097738",
    "1553717477878403132",
    "1553717480516489278",
    "1553717489538437201",
    "1553717494324138084",
    "1553717499139465256",
    "1553717504067633172",
    "1553717513613738075",
    "1553717518818873385"
].join(",");

const DEFAULT_CHAT_CHANNEL_IDS = [
    "1553717559843491840",
    "1553717425361522729",
    "1553717555674222622"
].join(",");

const DEFAULT_VOTE_CHANNEL_ID = "1553717553526743080";
const EMOJI_SOURCE_GUILD_ID = "984879183719198750";
const KNOWN_EMOJI_IDS: Record<string, string> = {
    red_heart: "1575203772936757480",
    "32813hellokitty": "1553748284214878299"
};

interface RoleInfo {
    id: string;
    name: string;
    colorHex: string;
    position: number;
}

interface UserInfo {
    userId: string;
    username: string;
    displayName: string;
    avatarUrl: string;
    roles: RoleInfo[];
}

interface SpeakerInfo {
    userId: string;
    displayName: string;
    avatarUrl: string;
    roles: RoleInfo[];
}

interface IncomingCommand {
    requestId?: string;
    action?: string;
    payload?: Record<string, any>;
}

interface VoiceStateUpdateEvent {
    voiceStates: VoiceState[];
}

interface VoiceChannelSelectEvent {
    channelId: string | null;
    guildId: string | null;
}

interface ReactionUpdateEvent {
    channelId?: string;
    messageId?: string;
    userId?: string;
    emoji?: { id?: string | null; name?: string | null; animated?: boolean; };
}

const settings = definePluginSettings({
    wsUrl: {
        type: OptionType.STRING,
        description: "Local WebSocket server URL of the Windows overlay",
        default: "ws://127.0.0.1:47582",
        onChange: () => {
            if (isRunning) reconnectNow();
        }
    },
    roomChannelIds: {
        type: OptionType.STRING,
        description: "Comma or newline separated voice channel IDs (rooms) available for moving users",
        default: DEFAULT_ROOM_CHANNEL_IDS,
        multiline: true,
        onChange: () => {
            if (isRunning) sendStageSync();
        }
    },
    chatChannelIds: {
        type: OptionType.STRING,
        description: "Comma or newline separated text channel IDs to broadcast messages from",
        default: DEFAULT_CHAT_CHANNEL_IDS,
        multiline: true
    },
    maxOccupancyForFreeRoom: {
        type: OptionType.SLIDER,
        description: "Maximum number of users in a room to consider it free",
        default: 1,
        markers: [0, 1],
        stickToMarkers: true,
        onChange: () => {
            if (isRunning) sendStageSync();
        }
    },
    roomSelectionStrategy: {
        type: OptionType.SELECT,
        description: "How to pick a free room when moving a user",
        options: [
            { label: "Least occupied (0 first, then 1)", value: "least_occupied", default: true },
            { label: "First matching in list", value: "first_matching" }
        ]
    },
    ignoreSelf: {
        type: OptionType.BOOLEAN,
        description: "Do not send join notifications when you enter a voice channel",
        default: true
    },
    reconnectIntervalMs: {
        type: OptionType.NUMBER,
        description: "Reconnect interval in milliseconds when the overlay is unavailable",
        default: 3000,
        min: 500
    }
});

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let isRunning = false;
let wasInStage = false;
const voiceChannelMap = new Map<string, string | null>();

function parseChannelIds(raw: string): string[] {
    return raw
        .split(/[\s,]+/)
        .map(id => id.trim())
        .filter(Boolean);
}

function isStageChannel(channel: Channel | null | undefined): boolean {
    if (!channel) return false;
    return Boolean(channel.isGuildStageVoice?.() || channel.type === 13);
}

function getMemberRoles(guildId: string | null | undefined, userId: string): RoleInfo[] {
    if (!guildId) return [];
    const member = GuildMemberStore.getMember(guildId, userId);
    if (!member?.roles?.length) return [];

    const rolesSnapshot = GuildRoleStore.getRolesSnapshot(guildId);
    const roles: RoleInfo[] = [];

    for (const roleId of member.roles) {
        const role = rolesSnapshot?.[roleId] ?? GuildRoleStore.getRole(guildId, roleId);
        if (!role) continue;

        const colorHex = role.colorString
            || (role.color > 0 ? `#${role.color.toString(16).padStart(6, "0")}` : "#000000");

        roles.push({
            id: role.id,
            name: role.name,
            colorHex,
            position: role.position
        });
    }

    roles.sort((a, b) => b.position - a.position);
    return roles;
}

function buildUserInfo(guildId: string | null | undefined, userId: string): UserInfo {
    const user = UserStore.getUser(userId);
    const nick = guildId ? GuildMemberStore.getNick(guildId, userId) : null;
    const displayName = nick || user?.globalName || user?.username || userId;
    const avatarUrl = user?.getAvatarURL(guildId, 128, true) ?? "";

    return {
        userId,
        username: user?.username ?? "",
        displayName,
        avatarUrl,
        roles: getMemberRoles(guildId, userId)
    };
}

function getStageSpeakers(channelId: string | null | undefined, guildId: string | null | undefined): SpeakerInfo[] {
    if (!channelId) return [];
    const voiceStates = VoiceStateStore.getVoiceStatesForChannel(channelId);
    if (!voiceStates) return [];

    const speakers: SpeakerInfo[] = [];
    for (const vs of Object.values(voiceStates)) {
        if (!vs || vs.suppress) continue;
        const info = buildUserInfo(guildId ?? vs.guildId, vs.userId);
        speakers.push({
            userId: info.userId,
            displayName: info.displayName,
            avatarUrl: info.avatarUrl,
            roles: info.roles
        });
    }

    return speakers;
}

function getFreeRooms(guildId: string | null | undefined): Array<{ channel: Channel; count: number; }> {
    const maxOccupancy = settings.store.maxOccupancyForFreeRoom ?? 1;
    const parsedRoomIds = parseChannelIds(settings.store.roomChannelIds);
    const roomIds = parsedRoomIds.length > 0 ? parsedRoomIds : parseChannelIds(DEFAULT_ROOM_CHANNEL_IDS);
    const freeRooms: Array<{ channel: Channel; count: number; }> = [];

    for (const roomId of roomIds) {
        const channel = ChannelStore.getChannel(roomId);
        if (!channel) continue;
        if (guildId && channel.guild_id !== guildId) continue;

        const states = VoiceStateStore.getVoiceStatesForChannel(roomId);
        const count = states ? Object.keys(states).length : 0;
        if (count <= maxOccupancy) {
            freeRooms.push({ channel, count });
        }
    }

    return freeRooms;
}

function getCurrentChannelContext() {
    const currentUserId = UserStore.getCurrentUser()?.id ?? null;
    const channelId = SelectedChannelStore.getVoiceChannelId() ?? null;
    const channel = channelId ? ChannelStore.getChannel(channelId) : null;
    const guildId = channel?.guild_id ?? SelectedGuildStore.getGuildId() ?? null;
    const isStage = isStageChannel(channel);
    const speakers = isStage ? getStageSpeakers(channelId, guildId) : [];
    const freeRoomEntries = getFreeRooms(channel?.guild_id ?? null);
    const freeRooms = freeRoomEntries.map(({ channel: room, count }) => ({
        id: room.id,
        name: room.name || room.id,
        occupancy: count
    }));
    const freeRoomsCount = freeRooms.length;

    return {
        currentUserId,
        guildId,
        channelId,
        isStage,
        speakers,
        freeRooms,
        freeRoomsCount
    };
}

function sendJson(type: string, payload: unknown) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
        ws.send(JSON.stringify({ type, payload }));
    } catch (err) {
        logger.debug("Failed to send WebSocket message", err);
    }
}

function sendSyncState() {
    const ctx = getCurrentChannelContext();
    wasInStage = ctx.isStage;
    sendJson("sync_state", ctx);
}

function sendStageSync() {
    const ctx = getCurrentChannelContext();
    wasInStage = ctx.isStage;
    sendJson("stage_sync", {
        guildId: ctx.guildId,
        channelId: ctx.channelId,
        isStage: ctx.isStage,
        speakers: ctx.speakers,
        freeRooms: ctx.freeRooms,
        freeRoomsCount: ctx.freeRoomsCount
    });
}

function mapApiError(err: any): string {
    const status = err?.status ?? err?.code;
    if (status === 403) return "MISSING_PERMISSIONS";
    if (status === 429) return "RATE_LIMITED";
    return err?.body?.message || err?.message || "UNKNOWN_ERROR";
}

function sendActionResult(
    requestId: string | undefined,
    action: string,
    ok: boolean,
    targetChannelId: string | null,
    targetChannelName: string | null,
    error: string | null
) {
    sendJson("action_result", {
        requestId: requestId ?? null,
        action,
        ok,
        targetChannelId,
        targetChannelName,
        error
    });
}

async function handleMoveToFreeRoom(requestId: string | undefined, payload: Record<string, any>) {
    const guildId = payload?.guildId as string | undefined;
    const userId = payload?.userId as string | undefined;
    const targetChannelId = payload?.targetChannelId as string | undefined;

    if (!guildId || !userId) {
        sendActionResult(requestId, "move_to_free_room", false, null, null, "INVALID_PAYLOAD");
        return;
    }

    const freeRooms = getFreeRooms(guildId);
    if (freeRooms.length === 0) {
        sendActionResult(requestId, "move_to_free_room", false, null, null, "NO_FREE_ROOMS");
        return;
    }

    const explicitTarget = targetChannelId
        ? freeRooms.find(r => r.channel.id === targetChannelId)
        : undefined;

    const target = explicitTarget
        ?? (settings.store.roomSelectionStrategy === "least_occupied"
            ? [...freeRooms].sort((a, b) => a.count - b.count)[0]
            : freeRooms[0]);

    try {
        await RestAPI.patch({
            url: `/guilds/${guildId}/members/${userId}`,
            body: { channel_id: target.channel.id }
        });

        sendActionResult(
            requestId,
            "move_to_free_room",
            true,
            target.channel.id,
            target.channel.name ?? null,
            null
        );
    } catch (err) {
        sendActionResult(requestId, "move_to_free_room", false, null, null, mapApiError(err));
    }
}

async function handleSuppressFromStage(requestId: string | undefined, payload: Record<string, any>) {
    const guildId = payload?.guildId as string | undefined;
    const channelId = payload?.channelId as string | undefined;
    const userId = payload?.userId as string | undefined;

    if (!guildId || !channelId || !userId) {
        sendActionResult(requestId, "suppress_from_stage", false, null, null, "INVALID_PAYLOAD");
        return;
    }

    try {
        await RestAPI.patch({
            url: `/guilds/${guildId}/voice-states/${userId}`,
            body: { channel_id: channelId, suppress: true }
        });

        sendActionResult(requestId, "suppress_from_stage", true, channelId, null, null);
    } catch (err) {
        sendActionResult(requestId, "suppress_from_stage", false, null, null, mapApiError(err));
    }
}

function formatCustomEmoji(emoji: { id: string; name: string; animated?: boolean; }): string {
    return `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>`;
}

function resolveCustomEmoji(name: string, guildId: string | null | undefined, fallback: string): string {
    if (guildId) {
        const guildEmoji = EmojiStore.getGuildEmoji(guildId)?.find(e => e.name === name);
        if (guildEmoji) return formatCustomEmoji(guildEmoji);
    }

    const sourceEmoji = EmojiStore.getGuildEmoji(EMOJI_SOURCE_GUILD_ID)?.find(e => e.name === name);
    if (sourceEmoji) return formatCustomEmoji(sourceEmoji);

    const knownId = KNOWN_EMOJI_IDS[name];
    if (knownId) {
        const cached = EmojiStore.getCustomEmojiById(knownId);
        return cached ? formatCustomEmoji(cached) : `<:${name}:${knownId}>`;
    }

    const anyEmoji = EmojiStore.getGuildEmoji(null)?.find(e => e.name === name);
    if (anyEmoji) return formatCustomEmoji(anyEmoji);

    return fallback;
}

async function handleSendVote(requestId: string | undefined, payload: Record<string, any>) {
    const channelId = (payload?.channelId as string | undefined)?.trim() || DEFAULT_VOTE_CHANNEL_ID;
    const rawUserIds = Array.isArray(payload?.userIds)
        ? payload.userIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];

    if (rawUserIds.length === 0) {
        sendActionResult(requestId, "send_vote", false, null, null, "INVALID_PAYLOAD");
        return;
    }

    const channel = ChannelStore.getChannel(channelId);
    const guildId = (payload?.guildId as string | undefined) ?? channel?.guild_id ?? SelectedGuildStore.getGuildId() ?? null;

    const redHeartEmoji = resolveCustomEmoji("red_heart", guildId, "❤️");
    const helloKittyEmoji = resolveCustomEmoji("32813hellokitty", guildId, ":32813hellokitty:");

    const content = rawUserIds.length === 1
        ? `<@${rawUserIds[0]}> ${redHeartEmoji}`
        : `<@${rawUserIds[0]}> ${helloKittyEmoji} <@${rawUserIds[1]}>`;

    try {
        const res = await RestAPI.post({
            url: Constants.Endpoints.MESSAGES(channelId),
            body: {
                content,
                allowed_mentions: { users: rawUserIds }
            }
        });

        const messageId = res?.body?.id as string | undefined;
        let reactionWarning: string | null = null;

        if (messageId) {
            const reaction = (payload?.reaction as string | undefined)?.trim() || "❤️";
            try {
                await RestAPI.put({
                    url: `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(reaction)}/@me`
                });
            } catch (reactionErr) {
                reactionWarning = mapApiError(reactionErr);
                logger.debug("Failed to add vote reaction", reactionErr);
            }
        }

        sendActionResult(requestId, "send_vote", true, channelId, channel?.name ?? null, reactionWarning);
    } catch (err) {
        sendActionResult(requestId, "send_vote", false, null, null, mapApiError(err));
    }
}

function handleIncomingMessage(rawData: string) {
    let command: IncomingCommand;
    try {
        command = JSON.parse(rawData);
    } catch {
        return;
    }

    const { requestId, action, payload = {} } = command;
    if (action === "move_to_free_room") {
        void handleMoveToFreeRoom(requestId, payload);
    } else if (action === "suppress_from_stage") {
        void handleSuppressFromStage(requestId, payload);
    } else if (action === "send_vote") {
        void handleSendVote(requestId, payload);
    }
}

function clearReconnectTimer() {
    if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function scheduleReconnect() {
    if (!isRunning || reconnectTimer !== null) return;
    const delay = Math.max(500, Number(settings.store.reconnectIntervalMs) || 3000);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
    }, delay);
}

function closeSocket() {
    clearReconnectTimer();
    if (!ws) return;

    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;

    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
    }
    ws = null;
}

function reconnectNow() {
    closeSocket();
    connect();
}

function connect() {
    if (!isRunning) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    const url = settings.store.wsUrl.trim();
    if (!url) return;

    try {
        const socket = new WebSocket(url);
        ws = socket;

        socket.onopen = () => {
            if (ws !== socket || !isRunning) return;
            sendSyncState();
        };

        socket.onmessage = event => {
            if (typeof event.data === "string") {
                handleIncomingMessage(event.data);
            }
        };

        socket.onerror = () => {
            // Silent reconnect is handled in onclose
        };

        socket.onclose = () => {
            if (ws === socket) {
                ws = null;
            }
            scheduleReconnect();
        };
    } catch {
        scheduleReconnect();
    }
}

function initVoiceChannelMap() {
    voiceChannelMap.clear();
    const allStates = VoiceStateStore.getAllVoiceStates();
    if (!allStates) return;

    for (const guildStates of Object.values(allStates)) {
        if (!guildStates) continue;
        for (const vs of Object.values(guildStates)) {
            if (vs?.userId) {
                voiceChannelMap.set(vs.userId, vs.channelId ?? null);
            }
        }
    }
}

export default definePlugin({
    name: "DiscordIslandBridge",
    description: "WebSocket bridge between Discord and a local Windows Dynamic Island overlay",
    authors: [Devs.noloverme],

    settings,

    flux: {
        CONNECTION_OPEN() {
            if (!isRunning) return;
            initVoiceChannelMap();
            sendSyncState();
        },

        GUILD_CREATE({ guild }: { guild?: { id?: string; }; }) {
            if (!isRunning || !guild?.id) return;
            const roomIds = parseChannelIds(settings.store.roomChannelIds);
            const hasWatchedRoom = roomIds.some(id => ChannelStore.getChannel(id)?.guild_id === guild.id);
            if (hasWatchedRoom) {
                initVoiceChannelMap();
                sendSyncState();
            }
        },

        VOICE_STATE_UPDATES({ voiceStates }: VoiceStateUpdateEvent) {
            if (!isRunning || !voiceStates?.length) return;

            const currentUserId = UserStore.getCurrentUser()?.id ?? null;
            const myChannelId = SelectedChannelStore.getVoiceChannelId() ?? null;
            const myChannel = myChannelId ? ChannelStore.getChannel(myChannelId) : null;
            const myIsStage = isStageChannel(myChannel);
            const roomIds = new Set(parseChannelIds(settings.store.roomChannelIds));

            let shouldSendStageSync = false;

            for (const vs of voiceStates) {
                const prevChannelId = voiceChannelMap.get(vs.userId) ?? null;
                const newChannelId = vs.channelId ?? null;
                voiceChannelMap.set(vs.userId, newChannelId);

                if (myChannelId && newChannelId === myChannelId && prevChannelId !== myChannelId) {
                    if (!settings.store.ignoreSelf || vs.userId !== currentUserId) {
                        const guildId = myChannel?.guild_id ?? vs.guildId ?? SelectedGuildStore.getGuildId() ?? null;
                        sendJson("user_joined", {
                            guildId,
                            channelId: myChannelId,
                            channelName: myChannel?.name ?? "",
                            isStage: myIsStage,
                            user: buildUserInfo(guildId, vs.userId)
                        });
                    }
                }

                if (
                    (myIsStage && (newChannelId === myChannelId || prevChannelId === myChannelId))
                    || (newChannelId && roomIds.has(newChannelId))
                    || (prevChannelId && roomIds.has(prevChannelId))
                ) {
                    shouldSendStageSync = true;
                }
            }

            if (shouldSendStageSync) {
                sendStageSync();
            }
        },

        VOICE_CHANNEL_SELECT(_event: VoiceChannelSelectEvent) {
            if (!isRunning) return;

            const ctx = getCurrentChannelContext();
            if (ctx.isStage || wasInStage) {
                sendStageSync();
            }
            sendSyncState();
        },

        MESSAGE_CREATE({ message, optimistic }: { message: Message; optimistic?: boolean; }) {
            if (!isRunning || optimistic || !message?.channel_id) return;

            const chatIds = new Set(parseChannelIds(settings.store.chatChannelIds));
            if (!chatIds.has(message.channel_id)) return;

            const channel = ChannelStore.getChannel(message.channel_id);
            const guildId = channel?.guild_id ?? null;
            const authorId = message.author?.id ?? "";
            const user = authorId && UserStore.getUser(authorId)
                ? buildUserInfo(guildId, authorId)
                : {
                    userId: authorId,
                    username: message.author?.username ?? "",
                    displayName: message.author?.globalName || message.author?.username || authorId,
                    avatarUrl: "",
                    roles: guildId && authorId ? getMemberRoles(guildId, authorId) : []
                };

            const timestamp = message.timestamp instanceof Date
                ? message.timestamp.toISOString()
                : (message.timestamp ?? new Date().toISOString());

            const content = message.content ?? "";
            const mentions: Record<string, { displayName: string; colorHex?: string; }> = {};
            const mentionRoles: Record<string, { name: string; colorHex?: string; }> = {};
            const mentionChannels: Record<string, { name: string; guildId?: string; }> = {};

            for (const mUser of (message.mentions ?? []) as Array<string | { id?: string; username?: string; globalName?: string; global_name?: string; }>) {
                const uid = typeof mUser === "string" ? mUser : mUser?.id;
                if (!uid) continue;
                const uInfo = buildUserInfo(guildId, uid);
                const topRole = uInfo.roles[0];
                const fallbackName = typeof mUser === "string" ? uid : (mUser.globalName || mUser.global_name || mUser.username || uid);
                mentions[uid] = {
                    displayName: uInfo.displayName || fallbackName,
                    colorHex: topRole?.colorHex
                };
            }

            for (const match of content.matchAll(/<@!?(\d+)>/g)) {
                const uid = match[1];
                if (!mentions[uid]) {
                    const uInfo = buildUserInfo(guildId, uid);
                    mentions[uid] = {
                        displayName: uInfo.displayName,
                        colorHex: uInfo.roles[0]?.colorHex
                    };
                }
            }

            if (guildId) {
                const rolesSnapshot = GuildRoleStore.getRolesSnapshot(guildId);
                for (const match of content.matchAll(/<@&(\d+)>/g)) {
                    const rid = match[1];
                    if (mentionRoles[rid]) continue;
                    const role = rolesSnapshot?.[rid] ?? GuildRoleStore.getRole(guildId, rid);
                    if (role) {
                        const colorHex = role.colorString
                            || (role.color > 0 ? `#${role.color.toString(16).padStart(6, "0")}` : undefined);
                        mentionRoles[rid] = { name: role.name, colorHex };
                    }
                }
            }

            for (const match of content.matchAll(/<#(\d+)>/g)) {
                const cid = match[1];
                if (mentionChannels[cid]) continue;
                const ch = ChannelStore.getChannel(cid);
                if (ch) {
                    mentionChannels[cid] = {
                        name: ch.name || cid,
                        guildId: ch.guild_id ?? undefined
                    };
                }
            }

            const reactions = (message.reactions ?? []).map((r: any) => ({
                emoji: {
                    id: r.emoji?.id ?? null,
                    name: r.emoji?.name ?? "",
                    animated: Boolean(r.emoji?.animated)
                },
                count: Number(r.count) || 1,
                me: Boolean(r.me)
            }));

            sendJson("chat_message", {
                guildId,
                channelId: message.channel_id,
                channelName: channel?.name ?? "",
                messageId: message.id,
                content,
                timestamp,
                mentions,
                mentionRoles,
                mentionChannels,
                reactions,
                attachments: (message.attachments ?? []).map(att => ({
                    id: att.id,
                    filename: att.filename,
                    url: att.url,
                    contentType: att.content_type ?? null
                })),
                hasEmbeds: Boolean(message.embeds?.length),
                user
            });
        },

        MESSAGE_REACTION_ADD(event: ReactionUpdateEvent) {
            if (!isRunning || !event?.channelId || !event?.messageId || !event?.emoji) return;
            const chatIds = new Set(parseChannelIds(settings.store.chatChannelIds));
            if (!chatIds.has(event.channelId)) return;

            const currentUserId = UserStore.getCurrentUser()?.id ?? null;
            sendJson("chat_reaction", {
                channelId: event.channelId,
                messageId: event.messageId,
                action: "add",
                me: Boolean(currentUserId && event.userId === currentUserId),
                emoji: {
                    id: event.emoji.id ?? null,
                    name: event.emoji.name ?? "",
                    animated: Boolean(event.emoji.animated)
                }
            });
        },

        MESSAGE_REACTION_REMOVE(event: ReactionUpdateEvent) {
            if (!isRunning || !event?.channelId || !event?.messageId || !event?.emoji) return;
            const chatIds = new Set(parseChannelIds(settings.store.chatChannelIds));
            if (!chatIds.has(event.channelId)) return;

            const currentUserId = UserStore.getCurrentUser()?.id ?? null;
            sendJson("chat_reaction", {
                channelId: event.channelId,
                messageId: event.messageId,
                action: "remove",
                me: Boolean(currentUserId && event.userId === currentUserId),
                emoji: {
                    id: event.emoji.id ?? null,
                    name: event.emoji.name ?? "",
                    animated: Boolean(event.emoji.animated)
                }
            });
        },

        MESSAGE_REACTION_REMOVE_ALL(event: { channelId?: string; messageId?: string; }) {
            if (!isRunning || !event?.channelId || !event?.messageId) return;
            const chatIds = new Set(parseChannelIds(settings.store.chatChannelIds));
            if (!chatIds.has(event.channelId)) return;

            sendJson("chat_reaction", {
                channelId: event.channelId,
                messageId: event.messageId,
                action: "clear"
            });
        }
    },

    start() {
        isRunning = true;
        initVoiceChannelMap();
        connect();
    },

    stop() {
        isRunning = false;
        wasInStage = false;
        closeSocket();
        voiceChannelMap.clear();
    }
});
