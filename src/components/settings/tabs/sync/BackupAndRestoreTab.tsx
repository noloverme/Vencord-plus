/*
 * Vencord, a modification for Discord's desktop app
 * Copyright (c) 2022 Vendicated and contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { downloadSettingsBackup, uploadSettingsBackup } from "@api/SettingsSync/offline";
import { Button } from "@components/Button";
import { Card } from "@components/Card";
import { Flex } from "@components/Flex";
import { Heading } from "@components/Heading";
import { Margins } from "@components/margins";
import { Paragraph } from "@components/Paragraph";
import { SettingsTab, wrapTab } from "@components/settings/tabs/BaseTab";
import { Text } from "@components/Text";
import { t } from "@utils/locale";

function BackupAndRestoreTab() {
    return (
        <SettingsTab>
            <Flex flexDirection="column" gap="0.5em">
                <Card variant="warning">
                    <Heading tag="h4">{t("Warning", "Внимание")}</Heading>
                    <Paragraph>{t("Importing a settings file will overwrite your current settings.", "Импорт файла настроек перезапишет текущие настройки.")}</Paragraph>
                </Card>

                <Paragraph size="md" className={Margins.bottom8}>
                    {t("You can import and export your Vencord settings as a JSON file. This allows you to easily transfer your settings to another device, or recover your settings after reinstalling Vencord or Discord.", "Настройки Vencord можно импортировать и экспортировать как JSON-файл. Так легко перенести настройки на другое устройство или восстановить после переустановки Vencord/Discord.")}
                </Paragraph>

                <Heading tag="h4">{t("Settings Export contains:", "Экспорт содержит:")}</Heading>
                <Text size="md" className={Margins.bottom8}>
                    <ul>
                        <li>&mdash; {t("Custom QuickCSS", "Кастомный QuickCSS")}</li>
                        <li>&mdash; {t("Theme Links", "Ссылки на темы")}</li>
                        <li>&mdash; {t("Plugin Settings", "Настройки плагинов")}</li>
                    </ul>
                </Text>

                <Flex>
                    <Button onClick={() => uploadSettingsBackup()}>
                        {t("Import Settings", "Импортировать")}
                    </Button>
                    <Button onClick={downloadSettingsBackup}>
                        {t("Export Settings", "Экспортировать")}
                    </Button>
                </Flex>
            </Flex>
        </SettingsTab >
    );
}

export default wrapTab(BackupAndRestoreTab, "Backup & Restore");
