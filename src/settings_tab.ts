// settings_tab.ts

import PluginsAnnotations from "main";
import { handleMarkdownFilePathChange, readAnnotationsFromMdFile, writeAnnotationsToMdFile } from "manageAnnotations";
import { App, normalizePath, Notice, Platform, PluginSettingTab, Setting, SettingDefinitionItem, SettingGroupItem, ToggleComponent } from "obsidian";
import { PluginAnnotationDict } from "types";
import { parseFilePath, FileSuggestion, downloadJson, showConfirmationDialog, backupSettings, setLockIcon, sortAnnotations } from "utils";
import { DEFAULT_SETTINGS } from 'default_settings';
import { AnnotationControl } from "annotation_control";


declare const moment: typeof import('moment');

export class PluginsAnnotationsSettingTab extends PluginSettingTab {
    plugin: PluginsAnnotations;

    private uninstalledPlugins: PluginAnnotationDict = {};
    private backupManager: BackupManager;

    // True after the user turns "Store annotations in a Markdown file" on. With no
    // path configured yet, the path is still empty, so the toggle state and the
    // visibility of the path row cannot be derived from the path alone.
    private isMarkdownFileToggleOn = false;

    constructor(app: App, plugin: PluginsAnnotations) {
        super(app, plugin);
        this.plugin = plugin;
        this.backupManager = new BackupManager(plugin, () => this.update());
        this.containerEl.classList.add('plugin-comment-settings');
    }

    // Leaving the tab with the toggle on but no path configured turns the toggle off,
    // so the next time the tab is opened it does not show the toggle on with an empty field.
    hide(): void {
        if (this.plugin.settings.markdown_file_path === '') {
            this.isMarkdownFileToggleOn = false;
        }
        super.hide();
    }

    // Declarative settings (Obsidian 1.13.0+) read/write `this.plugin.settings` directly.
    // Override the write path only, so every `control` entry below goes through the
    // existing debounced save instead of an immediate, undebounced saveData() call, and
    // also refreshes the rendered annotations of no-longer-installed plugins, which
    // depend on several of these settings (labels, placeholders).
    setControlValue(key: string, value: unknown): Promise<void> {
        // `key` always comes from a `control` definition below, all of which name real
        // top-level properties of PluginsAnnotationsSettings.
        (this.plugin.settings as unknown as Record<string, unknown>)[key] = value;

        // The community plugin list backing the GitHub icons is only fetched at startup
        // when the icons are enabled, so switching them on later has to fetch it now.
        if (key === 'show_github_icons' && value === true) {
            void this.plugin.loadCommunityPluginsJson();
        }

        // The settings page that is open is this plugin's own, so the toggle has to
        // add or remove its annotation now.
        if (key === 'show_annotation_in_plugin_settings') {
            this.plugin.refreshSettingsPageAnnotation();
        }

        return new Promise<void>((resolve) => {
            this.plugin.debouncedSaveAnnotations(() => {
                this.updateUninstalledPluginSettings();
                resolve();
            });
        });
    }

    // Re-renders the annotation previews of the no-longer-installed plugins in place,
    // without rebuilding the whole tab, so editing a label doesn't steal focus from
    // the field being typed into.
    private updateUninstalledPluginSettings(): void {
        const elements = this.containerEl.querySelectorAll('div.setting-item-description.plugin-comment-annotation');
        elements.forEach((descEl) => {
            if (descEl.instanceOf(HTMLElement)) {
                const pluginId = descEl.dataset.plugin;
                const annotation = pluginId ? this.uninstalledPlugins[pluginId] : undefined;
                if (pluginId && annotation) {
                    descEl.empty();
                    new AnnotationControl(this.plugin, descEl, pluginId, annotation.name);
                }
            }
        });
    }

    getSettingDefinitions(): SettingDefinitionItem[] {
        // Recomputed on every render so the list reflects plugins installed or
        // uninstalled while the tab was open.
        this.uninstalledPlugins = this.plugin.getUninstalledPlugins();

        const createPluginsPaneFragment = (): DocumentFragment => {
            return createFragment((frag) => {
                const em = frag.createEl('em');
                const link = frag.createEl('a', { href: '#', text: 'Community plugins'});
                link.onclick = () => {
                    this.app.setting.openTabById('community-plugins');
                };
                em.appendChild(link);
            });
        };

        return [
            {
                type: 'group',
                heading: 'Editing annotations',
                items: [
                    {
                        name: 'How to edit annotations',
                        render: (setting) => {
                            setting.setName(createFragment((frag) => {
                                const div = frag.createDiv({ cls: 'plugin-comment-instructions' });

                                const p1 = div.createEl('p');
                                p1.appendText('To add or edit your personal annotations for the installed plugins, go to the ');
                                p1.appendChild(createPluginsPaneFragment());
                                p1.appendText(' pane and click over the annotation field of the plugin you want to edit.');

                                // Previously created as a <p2> element, which is not valid HTML: browsers
                                // render unknown elements inline, so this paragraph neither behaved as a
                                // block nor picked up the `.plugin-comment-instructions > p` styling.
                                const p2 = div.createEl('p');
                                p2.setText("You can enter rich text annotations using Markdown just the same way you do in Obsidian. \
                                    Once you are finished editing, the Markdown annotation will be rendered correctly.");

                                const p3 = div.createEl('p');
                                p3.appendText("You can directly link notes inside your \
                                    vault by adding Obsidian links such as ");
                                // appendText rather than the `text` option: this is a code
                                // sample, not UI prose, so it must keep its capitalisation.
                                p3.createEl('code', { cls: 'plugin-comment-selectable' })
                                    .appendText('[[My notes/Review of plugin XYZ|my plugin note]]');
                                p3.appendText('.');
                            }));
                        },
                    },
                    {
                        name: 'Editable',
                        render: (setting) => this.renderEditableToggle(setting, createPluginsPaneFragment),
                    },
                ],
            },
            {
                type: 'group',
                heading: 'Storage',
                items: [
                    {
                        name: 'Store annotations in a Markdown file',
                        desc: createFragment((frag) => {
                            frag.appendText('With this option enabled, you can select a Markdown file in your vault to \
                            contain your personal annotations for the installed plugins; your annotations \
                            stored in this file will become the ground truth, and the ');
                            frag.createEl('code', {cls: 'plugin-comment-selectable'}).appendText('data.json');
                            frag.appendText(' file keeps a copy of them. If you select a file that already exists, \
                            you can either import your personal annotations from it or replace it with your \
                            current annotations. This feature is intended for power users who \
                            prefer to edit annotations directly from a Markdown file. \
                            A second advantage of this mode is that if you use links in your personal annotations \
                            to some of your notes in the vault, Obsidian updates those links when the notes are \
                            later renamed, provided "Automatically update internal links" is enabled in \
                            Settings → Files and links.');
                        }),
                        render: (setting) => this.renderMarkdownFileToggle(setting),
                    },
                    {
                        name: 'Markdown File Path',
                        visible: () => this.isMarkdownFileEnabled(),
                        render: (setting) => this.renderMarkdownFilePath(setting),
                    },
                ],
            },
            {
                type: 'group',
                heading: 'Display',
                items: [
                    {
                        name: 'Annotation label',
                        desc: createFragment((frag) => {
                            const label_version = Platform.isMobile ? 'mobile' : 'desktop';
                            frag.appendText(`Choose the annotation label for the ${label_version} version of Obsidian. \
                            Use HTML code if you want to format it. Enter an empty string if you want \
                            to hide the label. Use `);
                            frag.createEl('code',{cls: 'plugin-comment-selectable'}).appendText('${plugin_name}');
                            frag.appendText(' as a template for the plugin name; for example, you can generate automatic links to your notes with a label of the kind ');
                            frag.createEl('code', {'cls': 'plugin-comment-selectable'}).appendText('[[00 Meta/Installed plugins/${plugin_name}|${plugin_name}]]');
                            frag.appendText('.');
                        }),
                        control: {
                            type: 'text',
                            key: Platform.isMobile ? 'label_mobile' : 'label_desktop',
                            placeholder: 'Annotation label',
                        },
                    },
                    {
                        name: 'Placeholder label',
                        desc: createFragment((frag) => {
                            frag.appendText('Choose the label appearing where no user annotation is provied yet. Use ');
                            frag.createEl('code',{cls: 'plugin-comment-selectable'}).appendText('${plugin_name}');
                            frag.appendText(' as a template for the plugin name; for example, you can generate automatic \
                                links to your notes with a placeholder of the kind ');
                            frag.createEl('code', {'cls': 'plugin-comment-selectable'}).appendText('[[00 Meta/Installed plugins/${plugin_name}|${plugin_name}]]');
                            frag.appendText('.');
                        }),
                        control: { type: 'text', key: 'label_placeholder', placeholder: 'Annotation label' },
                    },
                    {
                        name: 'Hide empty annotations',
                        desc: createFragment((frag) => {
                            frag.appendText('If this option is enabled, only annotations set by the user \
                                will be shown. If you want to insert an annotation to a plugin for the first \
                                time, hover with the mouse over the chosen plugin in the ');
                            frag.appendChild(createPluginsPaneFragment());
                            frag.appendText(' pane. The annotation field will appear automatically.');

                            if (Platform.isMobile) {
                                // createEl() already appends to the fragment.
                                frag.createEl('p').createSpan({
                                    cls: 'mod-warning',
                                    text: 'On mobile devices, you can hover over plugins with your finger instead of using the mouse.',
                                });
                            }
                        }),
                        control: { type: 'toggle', key: 'hide_placeholders' },
                    },
                    {
                        name: 'Delete placeholder text when inserting a new annotation',
                        desc: 'If this option is enabled, the placeholder text will be deleted \
                                automatically when you start typing a new annotation. If disabled, \
                                the placeholder text will be selected for easier replacement. \
                                This is a minor customization.',
                        control: { type: 'toggle', key: 'delete_placeholder_string_on_insertion' },
                    },
                    {
                        name: 'Show annotations in the plugin browser',
                        desc: 'If this option is enabled, the community plugin browser shows the annotation of a plugin on its card in the list, and on its page below the description, where it can be edited too.',
                        control: { type: 'toggle', key: 'show_annotation_in_plugin_browser' },
                    },
                    {
                        name: 'Show annotations of plugins that are not installed',
                        desc: 'If this option is enabled, the plugin browser also shows the annotation of plugins that are not installed, so you can write notes about a plugin before installing it.',
                        control: { type: 'toggle', key: 'show_annotation_for_uninstalled_plugins' },
                    },
                    {
                        name: 'Show annotations in the plugin settings',
                        desc: 'If this option is enabled, the settings page of each community plugin shows its annotation at the top, where it can be edited too.',
                        control: { type: 'toggle', key: 'show_annotation_in_plugin_settings' },
                    },
                    {
                        name: 'Show GitHub links',
                        desc: "If this option is enabled, a clickable icon linking to the plugin's GitHub page will be displayed in the Community plugin pane.",
                        control: { type: 'toggle', key: 'show_github_icons' },
                    },
                    {
                        name: 'Include annotations in the installed plugins search',
                        desc: 'If this option is enabled, the search box of the installed plugins in the Community plugins pane also shows plugins whose annotation contains the search words.',
                        control: { type: 'toggle', key: 'search_annotations' },
                    },
                    {
                        name: 'Include annotations in the settings search',
                        desc: 'If this option is enabled, the Search settings box at the top of the settings window also finds plugins whose annotation matches the search words.',
                        control: { type: 'toggle', key: 'search_annotations_in_settings' },
                    },
                ],
            },
            {
                type: 'group',
                heading: 'Backups',
                items: [
                    {
                        name: 'Create a backup copy of your current settings and annotations',
                        render: (setting) => this.backupManager.renderButtons(setting),
                    },
                    {
                        name: 'Existing backups',
                        searchable: false,
                        visible: () => this.plugin.settings.backups.length > 0,
                        render: (setting) => this.backupManager.renderTable(setting),
                    },
                ],
            },
            {
                type: 'group',
                heading: 'Annotations of plugins that are not installed',
                items: [
                    {
                        name: 'Automatically remove personal annotations of uninstalled plugins',
                        desc: 'If this option is enabled, whenever a plugin is uninstalled, the \
                            attached personal annotation is automatically removed. \
                            If this option is disabled, you can still  manually remove the personal \
                            annotations of any plugin that is no longer installed. \
                            The list of the no longer installed plugins is shown below, when the list is not empty.',
                        control: { type: 'toggle', key: 'automatic_remove' },
                    },
                    {
                        name: 'List of plugins that are not installed',
                        desc: 'If you plan to reinstall the plugin in the future, \
                            it is recommended not to remove your annotations, as you can reuse them later.',
                        visible: () => Object.keys(this.uninstalledPlugins).length > 0,
                    },
                    // One row per no-longer-installed plugin, each rendering its own
                    // annotation preview and delete button.
                    ...sortAnnotations(this.uninstalledPlugins).map((pluginId): SettingGroupItem => ({
                        name: `Plugin ${this.uninstalledPlugins[pluginId].name}`,
                        searchable: false,
                        render: (setting) => this.renderUninstalledPlugin(setting, pluginId),
                    })),
                ],
            },
        ];
    }

    private renderUninstalledPlugin(setting: Setting, pluginId: string): void {
        setting.addButton(button => button
            .setButtonText('Delete')
            .setCta()
            .onClick(() => {
                // removeAnnotation() also drops the id from sortedPluginIds, which
                // getUninstalledPlugins() reads on the next render.
                this.plugin.removeAnnotation(pluginId);
                delete this.uninstalledPlugins[pluginId];
                this.plugin.debouncedSaveAnnotations();
                this.update();
            }));

        setting.descEl.dataset.plugin = pluginId;

        // Render the annotation
        new AnnotationControl(this.plugin, setting.descEl, pluginId, this.uninstalledPlugins[pluginId].name);

        // Set the attributes by applying the correct classes
        setting.descEl.classList.add('plugin-comment-annotation');
        setting.settingEl.classList.add('plugin-comment-uninstalled');
    }

    private renderEditableToggle(setting: Setting, createPluginsPaneFragment: () => DocumentFragment): void {
        let editable_toggle: ToggleComponent;
        setting.addToggle(toggle => {
            editable_toggle = toggle;
            toggle
            .setValue(this.plugin.settings.editable)
            .onChange((value: boolean) => {
                this.plugin.settings.editable = value;
                this.plugin.debouncedSaveAnnotations(() => { this.updateUninstalledPluginSettings(); });
            })
        });

        setting.setDesc(createFragment((frag) => {
            frag.appendText('If disabled, the annotations cannot be edited from the preference pane and are thus \
                protected against accidental changes.  In the ');
            frag.appendChild(createPluginsPaneFragment());
            frag.appendText(' pane, you can coveniently change this setting by clicking on the displayed icon');
            // Built in the order the icons appear, since createDiv() appends as it goes.
            const div = frag.createDiv({ cls: 'plugin-comment-icon-container' });
            div.appendText('{');
            const lock_icon = div.createDiv({ cls: 'clickable-icon' });
            setLockIcon(lock_icon, false);
            lock_icon.addEventListener('click', () => {
                editable_toggle.setValue(false);
            });
            div.appendText(',');
            const unlock_icon = div.createDiv({ cls: 'clickable-icon' });
            setLockIcon(unlock_icon, true);
            unlock_icon.addEventListener('click', () => {
                editable_toggle.setValue(true);
            });
            div.appendText('}');
            frag.appendText('which either locks (make non-editable) or unlocks (make editable) your personal annotations.')
        }));
    }

    private isMarkdownFileEnabled(): boolean {
        return this.isMarkdownFileToggleOn || this.plugin.settings.markdown_file_path !== '';
    }

    private renderMarkdownFileToggle(setting: Setting): void {
        setting.addToggle(toggle => {
            toggle
            .setValue(this.isMarkdownFileEnabled())
            .onChange(async (value: boolean) => {
                this.isMarkdownFileToggleOn = value;
                // Turning the toggle on shows an empty field: every path goes through
                // handleMarkdownFilePathChange(), which asks whether to create, import or
                // replace the file. Turning it off forgets the path.
                if (!value) {
                    this.plugin.settings.markdown_file_path = '';
                    this.plugin.debouncedSaveAnnotations();
                }
                // Rebuild rather than refreshDomState(): the "Markdown File Path" row is
                // gated by a `visible` predicate on this value, and a hidden row never had
                // its render callback run, so it has no DOM to reveal in place.
                this.update();
            })
        });
    }

    // Adopts an existing Markdown file: its annotations replace the current ones.
    // Saves data.json only; saveSettings() would also write the current annotations
    // back over the file before it has been read.
    private async importMarkdownFile(filepath: string): Promise<void> {
        const previousFilePath = this.plugin.settings.markdown_file_path;
        this.plugin.settings.markdown_file_path = filepath;
        const isImported = await readAnnotationsFromMdFile(this.plugin);
        if (!isImported) {
            this.plugin.settings.markdown_file_path = previousFilePath;
            new Notice('The annotations could not be imported from the selected file. See the developer console for details.');
            return;
        }
        this.plugin.sortPluginAnnotationsByName();
        await this.plugin.saveDataJson();
        await this.plugin.updateCommunityPluginPaneIfOpened();
        // Rebuild so the list of no-longer-installed plugins reflects the imported annotations.
        this.update();
    }

    private renderMarkdownFilePath(setting: Setting): void {
        let md_filepath_error_div: HTMLDivElement;
        setting.setDesc(createFragment((frag) => {
                frag.appendText('Markdown file where the plugins\' annotations are stored (e.g, ');
                frag.createEl('code', {'cls': 'plugin-comment-selectable'}).appendText('00 Meta/Misc/Plugins annotations.md');
                frag.appendText(').');
                md_filepath_error_div = frag.createDiv({cls: "mod-warning" });
                md_filepath_error_div.hide();
            }));

        setting.addText(text => {
            let processingChange = false;

            text.setPlaceholder('E.g.: 00 Meta/Plugins annotations.md');
            text.setValue(this.plugin.settings.markdown_file_path);

            const inputEl = text.inputEl;
            const fileSuggestion = new FileSuggestion(this.app, inputEl);

            const updateVaultFiles = () => {
                if(fileSuggestion) {
                    fileSuggestion.setSuggestions(this.app.vault.getFiles().filter((f) => f.extension === "md"));
                }
            }

            updateVaultFiles();

            const onChangeHandler = async (event: Event) => {
                if(processingChange) {
                    return;
                } else {
                    processingChange = true;
                }

                let filepath = inputEl.value;

                if(filepath === '' || filepath!==this.plugin.settings.markdown_file_path) { // if the path has changed

                    if(filepath.trim()==='') {
                        md_filepath_error_div.hide();
                        this.plugin.settings.markdown_file_path = '';
                        text.setValue(this.plugin.settings.markdown_file_path);
                        processingChange = false;
                        this.plugin.debouncedSaveAnnotations();
                        return;
                    }

                    filepath = normalizePath(filepath);

                    if (parseFilePath(filepath).ext !== '.md') {
                        md_filepath_error_div.setText('Error: the filename must end with .md extension.');
                        md_filepath_error_div.show();
                        this.plugin.settings.markdown_file_path = DEFAULT_SETTINGS.markdown_file_path; // reverts to the default behavior
                        await this.plugin.saveSettings();
                        processingChange = false;
                        return;
                    }

                    md_filepath_error_div.hide();
                    const action = await handleMarkdownFilePathChange(this.plugin, filepath);
                    if(action === 'write') {
                        this.plugin.settings.markdown_file_path = filepath;
                        const isWritten = await writeAnnotationsToMdFile(this.plugin);
                        if(!isWritten) {
                            // Same handling as a missing .md extension: keep the typed text in
                            // the field, and clear the path so hide() turns the toggle off.
                            md_filepath_error_div.setText('Error: the file could not be created. Check that the file name is valid.');
                            md_filepath_error_div.show();
                            this.plugin.settings.markdown_file_path = DEFAULT_SETTINGS.markdown_file_path;
                            await this.plugin.saveDataJson();
                            processingChange = false;
                            return;
                        }
                        await this.plugin.saveDataJson();
                        updateVaultFiles();
                    } else if(action === 'import') {
                        await this.importMarkdownFile(filepath);
                    }
                    text.setValue(this.plugin.settings.markdown_file_path);
                }

                processingChange = false;
            };

            // Wraps the async handler so it can be passed where a void-returning
            // listener is expected; the returned promise is intentionally ignored.
            const triggerChange = (event: Event) => { void onChangeHandler(event); };

            inputEl.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    triggerChange(event);
                }
            });

            inputEl.addEventListener('blur', triggerChange);

            // Use change explicitly instead of onChange because onChange
            // reacts to events of type `input` instead of `change`
            inputEl.addEventListener('change', triggerChange);
        });
    }
}

class BackupManager {
    private UNTITLED_BACKUP = 'Untitled backup';

    constructor(private plugin:PluginsAnnotations, private requestUpdate: () => void) {}

    renderButtons(setting: Setting) {
        const export_label = (Platform.isDesktopApp) ? ' Use the export and import buttons \
            to copy the current settings and annnotations to an external file and, vicevera, \
            to restore them from an external file.' : '';

        setting
            .setDesc('Use the backup button to create an internal backup copy. \
                You can customize the names of existing backups by clicking on their names once you have created them.'
                + export_label)
            .addButton(button => button
                .setButtonText('Create backup')
                .setCta()
                .onClick(async () => {
                    const backupName = this.UNTITLED_BACKUP;
                    await backupSettings(backupName,this.plugin.settings,this.plugin.settings.backups);
                    await this.plugin.saveSettings();
                    this.requestUpdate();
                })
            );

        setting.controlEl.classList.add('plugin-comment-export-buttons');

        if (Platform.isDesktopApp) {
            setting.addButton(button => button
                .setButtonText('Export')
                .setCta()
                .onClick(async () => {
                    const {backups:_,...rest} = this.plugin.settings;
                    downloadJson(rest);
                })
            );

            setting.addButton(button => button
                .setButtonText('Import')
                .setCta()
                .onClick(async () => {
                    // Create an input element to upload a file. It is never added to the
                    // document — it only exists to open the file picker via click() — so
                    // the global createEl() is used to build it detached.
                    const input = createEl('input');
                    input.type = 'file';
                    input.accept = '.json'; // Only allow JSON files

                    input.onchange = async () => {
                        const file = input.files?.[0];
                        if (file) {
                            // Read the file as text
                            const reader = new FileReader();
                            reader.onload = async (event) => {
                                try {
                                    // Parse the JSON file
                                    const importedData: unknown = JSON.parse(event.target?.result as string);

                                    // Validate and merge the imported settings
                                    if(importedData === undefined || importedData === null || typeof importedData !== 'object') throw new Error("Something went wrong with the data in the backup.");
                                    await this.plugin.loadSettings({...importedData,backups:this.plugin.settings.backups});
                                    new Notice('Settings successfully imported.');
                                    this.requestUpdate();
                                } catch (error) {
                                    console.error('Error importing settings:', error);
                                    new Notice('Failed to import settings. Please ensure the file is valid.');
                                }
                            };
                            reader.readAsText(file);
                        }
                    };

                    // Trigger the file input click
                    input.click();
                })
            );
        }
    }

    // Renders the table of existing backups into the row it is given. The row itself
    // becomes the table container, matching the plain `.setting-item` wrapper this
    // table lived in before the migration to declarative settings.
    renderTable(setting: Setting) {
        const backupTableContainer = setting.settingEl;
        backupTableContainer.empty();

        // Sort the backups by date (most recent first)
        this.plugin.settings.backups.sort((a, b) => b.date.getTime() - a.date.getTime());

        const tableDiv = backupTableContainer.createDiv({ cls: 'plugin-comment-backup-table' });

        // Create the header row
        const headerRow = tableDiv.createDiv({ cls: 'plugin-comment-backup-table-row header' });
        headerRow.createDiv({ cls: 'plugin-comment-backup-table-cell', text: 'Backup name' + (Platform.isMobileApp ? '' : ' (click to edit)') });
        headerRow.createDiv({ cls: 'plugin-comment-backup-table-cell', text: 'Created on' });
        headerRow.createDiv({ cls: 'plugin-comment-backup-table-cell', text: '' });

        this.plugin.settings.backups.forEach((backup) => {
                const rowDiv = tableDiv.createDiv({ cls: 'plugin-comment-backup-table-row' });

                // Backup name cell
                const nameCell = rowDiv.createDiv({ cls: 'plugin-comment-backup-table-cell plugin-comment-backup-name' });
                const nameDiv = nameCell.createDiv({ text: backup.name, attr: { contenteditable: 'true' } });

                // Handle saving the updated name when editing is complete
                nameDiv.addEventListener('input', () => {
                    const newName = nameDiv.innerText.trim();
                    backup.name = newName === '' ? this.UNTITLED_BACKUP : newName;
                    this.plugin.debouncedSaveAnnotations();
                });

                // Handle saving the updated name when editing is complete
                nameDiv.addEventListener('blur', () => {
                    const newName = nameDiv.innerText.trim();
                    if(newName === '') {
                        nameDiv.innerText = backup.name;
                    }
                    this.plugin.debouncedSaveAnnotations();
                });

                // Handle the Enter key to finish editing
                nameDiv.addEventListener('keydown', (event) => {
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        nameDiv.blur(); // Trigger the blur event to save the name
                    }
                });

                // Created on cell
                const dateCell = rowDiv.createDiv({ cls: 'plugin-comment-backup-table-cell' });
                dateCell.setText(moment(backup.date).format('YYYY-MM-DD HH:mm:ss'));

                // Add Restore and Delete buttons to the last cell
                const actionCell = rowDiv.createDiv({ cls: 'plugin-comment-backup-table-cell plugin-comment-backup-buttons' });
                const handleRestoreClick = async (): Promise<void> => {
                    const answer = await showConfirmationDialog(this.plugin.app, 'Delete backup',
                        createFragment((frag) => {
                            frag.appendText('You are about to restore the settings from the backup named ');
                            frag.createEl('strong',{text: backup.name});
                            frag.appendText(' created on ');
                            frag.createEl('strong',{text: moment(backup.date).format('YYYY-MM-DD HH:mm:ss')});
                            frag.appendText('. If you proceed, the current settings will be overwritten with those from the backup. \
                                If you want to keep a copy of the current settings, make a backup before proceeding.\
                                Do you want to proceed restoring the seettings from the backup?');
                        }));
                    if(answer) {
                        const settingsToBeRestored = structuredClone(backup.settings);
                        if(settingsToBeRestored === undefined || settingsToBeRestored === null || typeof settingsToBeRestored !== 'object') throw new Error("Something went wrong with the data in the backup.");
                        await this.plugin.loadSettings({...settingsToBeRestored, backups:this.plugin.settings.backups});
                        new Notice(`Annotations restored from backup "${backup.name}"`);
                        this.requestUpdate();
                    }
                };

                actionCell.createEl('button', { text: 'Restore', cls: 'mod-cta' })
                    .addEventListener('click', () => { void handleRestoreClick(); });

                const handleDeleteClick = async (): Promise<void> => {
                    const answer = await showConfirmationDialog(this.plugin.app, 'Delete backup',
                        createFragment((frag) => {
                            frag.appendText('You are about to delete the backup named ');
                            frag.createEl('strong',{text: backup.name});
                            frag.appendText(' created on ');
                            frag.createEl('strong',{text: moment(backup.date).format('YYYY-MM-DD HH:mm:ss')});
                            frag.appendText('. Do you want to continue?');
                        }));
                    if(answer) {
                        const index = this.plugin.settings.backups.indexOf(backup);
                        if (index !== -1) {
                            this.plugin.settings.backups.splice(index, 1);  // Removes the element at the found index
                        }
                        this.plugin.debouncedSaveAnnotations();
                        rowDiv.remove();
                        if(this.plugin.settings.backups.length===0) {
                            // The whole row is hidden by its `visible` predicate once
                            // there are no backups left.
                            this.requestUpdate();
                        }
                    }
                };

                actionCell.createEl('button', { text: 'Delete', cls: 'mod-cta' })
                    .addEventListener('click', () => { void handleDeleteClick(); });
        });
    }

}

