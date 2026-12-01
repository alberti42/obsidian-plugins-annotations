// main.ts

import {
    Plugin,
    Modal,
    Component,
    MarkdownRenderer,
    Setting,
    SettingTab,
    Platform,
    Plugins,
    PluginManifest,
    SettingDefinition,
    SettingDefinitionItem,
    FileSystemAdapter,
    TAbstractFile,
    App,
    requestUrl,
    // PluginSettingTab,
    // App,
} from 'obsidian';
import { around } from 'monkey-around';
import { CommunityPluginInfo, CommunityPluginInfoDict, isPluginAnnotation, isPluginsAnnotationsSettings, PluginAnnotation, PluginAnnotationDict, PluginBackup, PluginsAnnotationsSettings } from './types';
import { PluginAnnotationDict_1_4_0, PluginsAnnotationsSettings_1_4_0, PluginsAnnotationsSettings_1_3_0, isPluginAnnotationDictFormat_1_3_0, isSettingsFormat_1_3_0, isSettingsFormat_1_4_0, parseAnnotation_1_4_0, PluginsAnnotationsSettings_1_5_0, PluginAnnotationDict_1_5_0, isPluginsAnnotationsSettings_1_5_0, PluginsAnnotationsSettings_1_6_0, isPluginsAnnotationsSettings_1_6_0, } from 'types_legacy'
import { DEFAULT_SETTINGS_1_3_0, DEFAULT_SETTINGS_1_4_0, DEFAULT_SETTINGS_1_5_0, DEFAULT_SETTINGS_1_6_0 } from './defaults_legacy';
import { DEFAULT_SETTINGS } from 'default_settings';
import { PluginsAnnotationsSettingTab } from 'settings_tab'
import { readAnnotationsFromMdFile, writeAnnotationsToMdFile } from 'manageAnnotations';
import { backupSettings, debounceFactoryWithWaitMechanism, delay, setLockIcon, setSvgIcon, sortAnnotations } from 'utils';
import { AnnotationControl } from 'annotation_control';

import { svg_github_dark, svg_github_light } from "graphics";
    
// The parts of Obsidian's community plugin browser (a private `Modal` subclass) used here.
type PluginBrowser = Modal & {
	detailsEl?: HTMLElement,
	listEl?: HTMLElement,
	selectedItemId?: string | null,
	// One entry per plugin card in the grid; `descEl` exists once the card has been drawn.
	items?: Record<string, { el: HTMLElement, descEl: HTMLElement | null, name?: string }>,
};

export default class PluginsAnnotations extends Plugin {
    settings: PluginsAnnotationsSettings = structuredClone(DEFAULT_SETTINGS);
    pluginNameToIdMap: Record<string,string> = {};
    pluginIdToNameMap: Record<string,string> = {};
    sortedPluginIds: string[] = [];

    private lockIcon: HTMLDivElement | null = null;

    private communityPluginTab: SettingTab | undefined = undefined;
    private vaultPath: string | null = null;

    private community_plugins = {} as CommunityPluginInfoDict;

    // MutationObserver watching document.body class changes to detect Obsidian theme switches
    private themeObserver: MutationObserver | null = null;

     // Declare class methods that will be initialized in the constructor
    debouncedSaveAnnotations: (callback?: () => void) => void;
    waitForSaveToComplete: () => Promise<void>;

	private communityPluginSettingTabPatched = false;
	private pluginBrowserPatched = false;
	private pluginBrowserObservers = new Set<MutationObserver>();
	// Owns what MarkdownRenderer registers for each annotation rendered on a card.
	private browserCardComponents = new Map<HTMLElement, Component>();
	// Keeps the annotation at the top of the settings page of the plugin shown in Settings.
	private settingsPageObserver: MutationObserver | null = null;

    private listGitHubIcons:HTMLDivElement[] = [];

    // Live annotation controls, so the components they hold can be released instead of
    // living as long as the plugin.
    private annotationControls: AnnotationControl[] = [];

    annotationBeingEdited = false;

    constructor(app:App, manifest:PluginManifest) {
        super(app, manifest);

        // Set up debounced saving functions
        const timeout_debounced_saving_ms = 200;
        const { debouncedFct, waitFnc } = debounceFactoryWithWaitMechanism(
            async (callback: () => void = (): void => {}) => {
                await this.saveSettings();
                if(callback) callback();
            }, timeout_debounced_saving_ms);
        this.debouncedSaveAnnotations = debouncedFct;
        this.waitForSaveToComplete = waitFnc;
    }

    async onload() {
        // console.log('Loading Plugins Annotations');

        // Add settings tab. It avoids loading the setting at this stage
        // because the cache about the files in the vault is not created yet.
        this.addSettingTab(new PluginsAnnotationsSettingTab(this.app, this));
        
        this.app.workspace.onLayoutReady(this.onLayoutReady);

        // registerEvent() unregisters the listener automatically on unload.
        this.registerEvent(this.app.vault.on('modify', this.onModifiedFile));
    }

    // Declared as an arrow function (rather than bound in the constructor) so it
    // keeps its `this` binding when passed as a bare callback to vault.on/off.
    onModifiedFile = async (modifiedFile: TAbstractFile): Promise<void> => {
        if(this.settings.markdown_file_path !== '') {
            if (modifiedFile.path === this.settings.markdown_file_path) {
                if(!this.annotationBeingEdited) {
                    // Read new annotations
                    await readAnnotationsFromMdFile(this);

                    // Sort the plugins by name
                    this.sortPluginAnnotationsByName();

                    // Save the imported annotations to data.json
                    await this.saveDataJson();

                    // Update the community plugin pane if this is currently open
                    await this.updateCommunityPluginPaneIfOpened();
                }

            }
        }
    };

	// Declared as an arrow function (rather than bound in the constructor) so it
	// keeps its `this` binding when passed as a bare callback to workspace.onLayoutReady.
	onLayoutReady = async (): Promise<void> => {
		// Load the settings before anything else: loadCommunityPluginsJson() honours the
		// show_github_icons setting, so it must not run until the value saved by the user
		// is known. Otherwise it sees the default (true) and fetches even when the user
		// turned the GitHub icons off.
		await this.loadSettings();

		// Load the big json file containing the GitHub address of all community plugins
		const loadCommunityPluginsJsonPromise = this.loadCommunityPluginsJson();

		// Store a reference to the community plugin tab
		this.communityPluginTab = this.app.setting.settingTabs.find((tab:SettingTab):boolean => tab.id === "community-plugins");

		// Patch the rendering function of the community plugin preference pane
		if(this.communityPluginTab) {
			this.patchCommunityPluginSettingTab(this.communityPluginTab);
		} else {
			console.warn('[Plugins Annotations] Community plugins tab not found; hook not installed.');
		}

        // Monkey-patch functions to detect when community plugins are installed and uninstalled.
        this.hookOnInstallAndUninstallPlugins();

        // Show the annotations in the page of a plugin in the community plugin browser.
        this.hookOnPluginBrowser();

        // Show the annotation at the top of the settings page of each community plugin.
        this.hookOnPluginSettingsPages();

        // Install listener to theme changes
        if(this.communityPluginTab && this.communityPluginTab.containerEl) this.listenForThemeChange(this.communityPluginTab.containerEl);

        // Update the community plugin pane if this is currently open
        await this.updateCommunityPluginPaneIfOpened([loadCommunityPluginsJsonPromise]);
    };

    /* Load settings for different versions */
    async importSettings(data: unknown): Promise<boolean> {

        const importBackups: PluginBackup[] = [];

        // Set to true when the settings are updated to the new format
        let wasUpdated = false;
        
        // Nested function to handle different versions of settings
        const getSettingsFromData = async (data: unknown): Promise<unknown> => {
            if (isPluginsAnnotationsSettings(data)) {
                return data;
            } else if (isPluginsAnnotationsSettings_1_6_0(data)) {
                // Make a backup
                await backupSettings('Settings before upgrade from 1.5 to 1.6',data,importBackups);
                await delay(10); // add a small delay to shift the timestamp of the backup

                const settings: PluginsAnnotationsSettings = {
                    ...data,
                    "compatibility":"1.7.0",
                    show_github_icons:DEFAULT_SETTINGS.show_github_icons,
                    search_annotations:DEFAULT_SETTINGS.search_annotations,
                    search_annotations_in_settings:DEFAULT_SETTINGS.search_annotations_in_settings,
                    show_annotation_in_plugin_browser:DEFAULT_SETTINGS.show_annotation_in_plugin_browser,
                    show_annotation_for_uninstalled_plugins:DEFAULT_SETTINGS.show_annotation_for_uninstalled_plugins,
                    show_annotation_in_plugin_settings:DEFAULT_SETTINGS.show_annotation_in_plugin_settings
                };
                return settings;
            } else if (isPluginsAnnotationsSettings_1_5_0(data)) {
                // Make a backup
                await backupSettings('Settings before upgrade from 1.5 to 1.6',data,importBackups);
                await delay(10); // add a small delay to shift the timestamp of the backup

                // Upgrade annotations format
                const upgradedAnnotations: PluginAnnotationDict = {};
                for (const pluginId in data.annotations) {
                    const { type, ...rest } = data.annotations[pluginId];
                    upgradedAnnotations[pluginId] = rest;
                }

                const oldSettings: PluginsAnnotationsSettings_1_5_0 = data;

                // Update the data with the new format
                const default_new_settings = DEFAULT_SETTINGS_1_6_0;
                const newSettings: PluginsAnnotationsSettings_1_6_0 = {
                    ...oldSettings,
                    annotations: upgradedAnnotations,
                    plugins_annotations_uuid: default_new_settings.plugins_annotations_uuid,
                    compatibility: default_new_settings.compatibility,
                };
                wasUpdated = true;

                return await getSettingsFromData(newSettings);
            } else if (isSettingsFormat_1_4_0(data)) { // previous versions where the name of the plugins was not stored
                // Make a backup
                await backupSettings('Settings before upgrade from 1.4 to 1.5',data,importBackups);
                await delay(10); // add a small delay to shift the timestamp of the backup

                // Upgrade annotations format
                const upgradedAnnotations: PluginAnnotationDict_1_5_0 = {};
                for (const pluginId in data.annotations) {
                    const annotation = data.annotations[pluginId];
                    const {type,content} = parseAnnotation_1_4_0(annotation.anno);
                    upgradedAnnotations[pluginId] = {
                        name: annotation.name,
                        desc: content,
                        type: type,
                    };
                }

                const oldSettings: PluginsAnnotationsSettings_1_4_0 = data;

                // Update the data with the new format
                const default_new_settings = DEFAULT_SETTINGS_1_5_0;
                const newSettings: PluginsAnnotationsSettings_1_5_0 = {
                    ...oldSettings,
                    annotations: upgradedAnnotations,
                    plugins_annotations_uuid: default_new_settings.plugins_annotations_uuid,
                    backups: default_new_settings.backups,
                    compatibility: default_new_settings.compatibility,
                    markdown_file_path: default_new_settings.markdown_file_path
                };
                wasUpdated = true;

                return await getSettingsFromData(newSettings);
            } else if (isSettingsFormat_1_3_0(data)) { // previous versions where the name of the plugins was not stored
                // Make a backup
                await backupSettings('Settings before upgrade from 1.3 to 1.4',data,importBackups);
                await delay(10); // add a small delay to shift the timestamp of the backup

                // Upgrade annotations format
                const upgradedAnnotations: PluginAnnotationDict_1_4_0 = {};
                
                for (const pluginId in data.annotations) {
                    const annotation = data.annotations[pluginId];
                    upgradedAnnotations[pluginId] = {
                        name: this.pluginIdToNameMap[pluginId] || pluginId,
                        anno: annotation,
                    };
                }
                const oldSettings: PluginsAnnotationsSettings_1_3_0 = data;

                // Update the data with the new format
                const default_new_settings_1_4_0 = DEFAULT_SETTINGS_1_4_0
                const newSettings: PluginsAnnotationsSettings_1_4_0 = {
                    ...oldSettings,
                    annotations: upgradedAnnotations,
                    plugins_annotations_uuid: default_new_settings_1_4_0.plugins_annotations_uuid,
                };
                wasUpdated = true;
                return await getSettingsFromData(newSettings);
            } else {
                // Make a backup
                await backupSettings('Settings before upgrade from 1.0 to 1.3',data,importBackups);
                await delay(10); // add a small delay to shift the timestamp of the backup

                // Very first version of the plugin 1.0 -- no options were stored, only the dictionary of annotations
                const default_new_settings_1_3_0 = structuredClone(DEFAULT_SETTINGS_1_3_0);
                const newSettings: PluginsAnnotationsSettings_1_3_0 = default_new_settings_1_3_0;
                newSettings.annotations = isPluginAnnotationDictFormat_1_3_0(data) ? data : default_new_settings_1_3_0.annotations;
                wasUpdated = true;
                return await getSettingsFromData(newSettings);
            }
        };

        const importedSettings = await getSettingsFromData(data) as PluginsAnnotationsSettings;
    
        // for consistency, checks that all imported annotations contain the right information
        for (const pluginId in importedSettings.annotations) {
            if(!isPluginAnnotation(importedSettings.annotations[pluginId])) {
                delete importedSettings.annotations[pluginId];
            }
        }

        // Restore date/time stamps from JSON string format
        importedSettings.backups.forEach((backup: PluginBackup) => {
            backup.date = new Date(backup.date); // Convert the date string to a Date object
        });

        // Merge imported backups with backups created while importing the data
        importedSettings.backups = [...importBackups, ...importedSettings.backups];
        
        // Merge loaded settings with default settings
        this.settings = Object.assign({}, structuredClone(DEFAULT_SETTINGS), importedSettings);

        return wasUpdated;
    }

    async loadSettings(data?: unknown): Promise<void> {
        // Function loading settings. If `data` is provided, then it is a restore operations.

        // Create a mapping of names to IDs for the installed plugins
        this.pluginNameToIdMap = this.constructPluginNameToIdMap();
        this.pluginIdToNameMap = this.generateInvertedMap(this.pluginNameToIdMap);
        
        let isRestoreOperation;
        if(data === undefined) {
            // we load directly from file, but first wait until
            // the previous debounced writing operation is completed
            await this.waitForSaveToComplete();
            data = await this.loadData();
            isRestoreOperation = false;
        } else {
            isRestoreOperation = true;
        }
        
        if(data===undefined || data===null || typeof data !== 'object') {
            // if loadData failes, data is set to undefined
            // if loadData finds no file, data is set to null
            // in both cases, we use the default settings
            // we also added a check that data is of object type to be safer.
            data = structuredClone(DEFAULT_SETTINGS);
        }

        const wasUpdated = await this.importSettings(data);

        const saveData = (isRestoreOperation || wasUpdated) ? true : false;
        if(saveData) { // if it requires to store the new settings, the .md file will be overwritten
            await this.saveSettings();
        } else { // otherwise read from the md file
            if(this.settings.markdown_file_path!=='') {
                await readAnnotationsFromMdFile(this);
            }
        }

        // Sort the plugins by name
        this.sortPluginAnnotationsByName();
    }

    async updateCommunityPluginPaneIfOpened(promises?:Promise<void>[]) {
        // Check whether the community plugin pane is active, and if so apply show the personal annotations right away
        const activeTab = this.app.setting.activeTab;
        if (activeTab && activeTab.id === 'community-plugins') {
            if(promises) await Promise.all(promises);
            // This approach is not elegant, where we first remove all customizations and then add them again 
            // with the new settings. However, it is very fast, and it is called very rarely, only when the user
            // changes the configuration from an external editor or through the synchronization engine, and the
            // user has the preference pane open at the same time.
            this.removeCommentsFromTab();
            this.removeGitHubIcons();
            this.removeLockIcon();
            if(this.communityPluginTab && this.communityPluginTab.containerEl) await this.addLockIcon(this.communityPluginTab.containerEl);
            this.addAnnotations();
        }
    }

    async onExternalSettingsChange() {
        // Load settings
        const loadSettingsPromise = this.loadSettings();

        // Update the community plugin pane if this is currently open
        await this.updateCommunityPluginPaneIfOpened([loadSettingsPromise]);

        // Update the preference pane if this is currently open
        const activeTab = this.app.setting.activeTab;
        if(activeTab && activeTab instanceof PluginsAnnotationsSettingTab) activeTab.update();
    }

    // Store the path to the vault
    getVaultPath():string {
        if(this.vaultPath) return this.vaultPath;

        if (Platform.isDesktopApp) {
            // store the vault path
            const adapter = this.app.vault.adapter;
            if (!(adapter instanceof FileSystemAdapter)) {
                throw new Error("The vault folder could not be determined.");
            }
            // Normalize to POSIX-style path (avoids depending on Node's `path` module)
            const osSep = Platform.isWin ? '\\' : '/';
            this.vaultPath = adapter.getBasePath().split(osSep).join('/');
            
            return this.vaultPath;
        } else return "";
    }

    async saveDataJson() {
       try {
            await this.saveData(this.settings);
        } catch (error) {
            console.error('Failed to save annotations:', error);
        }
    }

    async saveSettings() {
        // Save the data to data.json file
        await this.saveDataJson();

        // Save annotations to the md file
        if(this.settings.markdown_file_path!=='') {
            try {
                await writeAnnotationsToMdFile(this);
            } catch (error) {
                console.error('Failed to save annotations to md file:', error);
            }
        }       
    }

    constructPluginNameToIdMap(): Record < string, string > {
        const map: Record < string, string > = {};
        for (const pluginId in this.app.plugins.manifests) {
            const plugin = this.app.plugins.manifests[pluginId];
            if (plugin) {
                map[plugin.name] = plugin.id;
            }
        }
        return map;
    }

    // Function to generate the inverted map
    generateInvertedMap(originalMap: Record < string, string >) {
        const invertedMap: Record < string, string > = {};
        for (const key in originalMap) {
            if (Object.prototype.hasOwnProperty.call(originalMap, key)) {
                const value = originalMap[key];
                invertedMap[value] = key;
            }
        }
        return invertedMap;
    }

	patchCommunityPluginSettingTab(tab:SettingTab) {
		if(this.communityPluginSettingTabPatched) return;

		// eslint-disable-next-line @typescript-eslint/no-this-alias -- captures the plugin instance so the patched function below (which has its own `this`) can still reach it
		const self = this;

        // Monkey patch the per-plugin renderer of the community-plugins tab.
		// Obsidian's declarative settings tab calls `renderInstalledPlugin(setting, manifest)`
		// for every plugin row, on both the initial render and every later re-render, so this
		// is the single hook we need for injecting annotations and the lock icon.
		const removeMonkeyPatchForRender = around(tab, {
			renderInstalledPlugin: (next: SettingTab['renderInstalledPlugin']) => {

				return function (this: SettingTab, setting: Setting, manifest: PluginManifest): void {
						// Render the plugin row using Obsidian's own implementation first.
						next.call(this, setting, manifest);

						const settingEl = setting.settingEl;
						if (settingEl.instanceOf(HTMLElement)) {
							self.addAnnotation(settingEl, manifest.id);
							// (Re)add the lock icon to the group heading. It is idempotent.
							void self.addLockIcon(this.containerEl);
						}
				};
			}
		});

        // Register the patch to ensure it gets cleaned up
        this.register(removeMonkeyPatchForRender);

		this.patchInstalledPluginsSearch(tab);

        this.communityPluginSettingTabPatched = true;
    }

	// Make the search box of the installed-plugins list also match the annotation text.
	// Obsidian's community-plugins tab returns a list definition with `search.match` from
	// `getSettingDefinitions()`; the list renderer reads `search.match` when it renders, and calls
	// `match(definition, query)` for each plugin row. We wrap `match` in the returned definition.
	patchInstalledPluginsSearch(tab: SettingTab) {
		// eslint-disable-next-line @typescript-eslint/no-this-alias -- captures the plugin instance so the patched function below (which has its own `this`) can still reach it
		const self = this;

		const removeMonkeyPatchForSearch = around(tab, {
			getSettingDefinitions: (next: SettingTab['getSettingDefinitions']) => {
				return function (this: SettingTab): SettingDefinitionItem[] {
					const items = next.call(this);

					// Map each plugin-row definition back to its plugin id.
					const idByDefinition = new Map<SettingDefinition, string>();
					const pluginDefinitions = this.pluginDefinitions ?? {};
					for (const pluginId of Object.keys(pluginDefinitions)) {
						idByDefinition.set(pluginDefinitions[pluginId], pluginId);
					}
					if (idByDefinition.size === 0) {
						return items;
					}

					// The global "Search settings..." box matches every alias of a definition,
					// while the installed-plugins search box reads only `aliases[0]` (the author).
					// Append the annotation as a further alias; the getter returns the current
					// annotation and honours the option each time the global search runs.
					// A plugin without author gets an empty first alias, so that the annotation
					// never becomes `aliases[0]` and the installed-plugins search ignores it.
					for (const [definition, pluginId] of idByDefinition) {
						const ownAliases = definition.aliases && definition.aliases.length > 0 ? definition.aliases : [''];
						Object.defineProperty(definition, 'aliases', {
							configurable: true,
							enumerable: true,
							get: (): string[] => {
								const annotation = self.settings.annotations[pluginId];
								if (!self.settings.search_annotations_in_settings || !annotation || annotation.desc === '') {
									return ownAliases;
								}
								return [...ownAliases, annotation.desc];
							},
						});
					}

					for (const item of items) {
						if (!('search' in item) || !item.search) {
							continue;
						}
						const search = item.search;
						const originalMatch = search.match;
						search.match = (definition: SettingDefinition, query: string): boolean => {
							if (originalMatch(definition, query)) {
								return true;
							}
							const pluginId = idByDefinition.get(definition);
							return pluginId !== undefined && self.annotationMatchesQuery(pluginId, query);
						};
					}
					return items;
				};
			}
		});

		// Rebuild the cached definitions now, and again after unpatching, so that the
		// wrapped `match` is used from the next render on and is gone after unloading.
		const refreshDefinitions = () => {
			if (Array.isArray(tab.settingItems) && tab.settingItems.length > 0) {
				tab.update();
			}
		};
		refreshDefinitions();
		this.register(() => {
			removeMonkeyPatchForSearch();
			refreshDefinitions();
		});
	}

	// Same rule as Obsidian's own search of the installed plugins: every word of the
	// query must occur, case-insensitively, in the annotation text.
	annotationMatchesQuery(pluginId: string, query: string): boolean {
		if (!this.settings.search_annotations) {
			return false;
		}
		const annotation = this.settings.annotations[pluginId];
		if (!annotation || annotation.desc === '') {
			return false;
		}
		const words = query.trim().toLowerCase().split(' ').filter((word) => word !== '');
		if (words.length === 0) {
			return true;
		}
		const text = annotation.desc.toLowerCase();
		return words.every((word) => text.includes(word));
    }

	// The community plugin browser (Settings -> Community plugins -> Browse) is a subclass of
	// Obsidian's `Modal` with no public constructor. Wrap `Modal.prototype.open` to catch the
	// first time it opens, then wrap `showItem(item)`, which renders the page of one plugin.
	hookOnPluginBrowser() {
		// eslint-disable-next-line @typescript-eslint/no-this-alias -- captures the plugin instance so the patched functions below (which have their own `this`) can still reach it
		const self = this;

		const removeMonkeyPatchForModal = around(Modal.prototype, {
			open: (next: Modal['open']) => {
				return function (this: Modal): void {
					next.call(this);
					self.patchPluginBrowser(this);
				};
			}
		});
		this.register(removeMonkeyPatchForModal);
	}

	private patchPluginBrowser(modal: Modal) {
		// The theme browser has the same class; only the plugin browser offers sort by "update".
		const browser = modal as PluginBrowser & { showItem?: unknown, sortOrderOptions?: unknown };
		if (!modal.modalEl.hasClass('mod-community-modal')
			|| typeof browser.showItem !== 'function'
			|| !Array.isArray(browser.sortOrderOptions)
			|| !browser.sortOrderOptions.includes('update')) {
			return;
		}

		// Obsidian draws the first cards of the grid before attaching them to `listEl`, and the
		// others while the user scrolls. Each time `listEl` changes, add the annotation to the
		// cards drawn so far. A new browser instance is created every time it is opened.
		// The browser opened before has been closed: release what its cards still hold.
		this.releaseBrowserCards();

		const listEl = browser.listEl;
		if (listEl) {
			const observer = new MutationObserver(() => this.addAnnotationsToBrowserCards(browser));
			observer.observe(listEl, { childList: true, subtree: true });
			this.pluginBrowserObservers.add(observer);
			this.addAnnotationsToBrowserCards(browser);
		}

		if (this.pluginBrowserPatched) return;

		// eslint-disable-next-line @typescript-eslint/no-this-alias -- captures the plugin instance so the patched function below (which has its own `this`) can still reach it
		const self = this;
		type ShowItem = (this: PluginBrowser, item: unknown) => Promise<void>;
		type SelectItem = (this: PluginBrowser, id: string | null) => unknown;

		const removeMonkeyPatchForShowItem = around(Object.getPrototypeOf(modal) as { showItem: ShowItem, selectItem: SelectItem }, {
			// Back in the grid after editing an annotation on a plugin page: update the cards.
			selectItem: (next: SelectItem) => {
				return function (this: PluginBrowser, id: string | null): unknown {
					const result = next.call(this, id);
					if (id === null) {
						self.addAnnotationsToBrowserCards(this);
					}
					return result;
				};
			},
			showItem: (next: ShowItem) => {
				return async function (this: PluginBrowser, item: unknown): Promise<void> {
					await next.call(this, item);
					try {
						self.addAnnotationToPluginBrowser(this, item);
					} catch (error) {
						console.error('[Plugins Annotations] Failed to add the annotation to the plugin browser:', error);
					}
				};
			}
		});
		this.register(removeMonkeyPatchForShowItem);
		this.register(() => this.releaseBrowserCards());
		this.pluginBrowserPatched = true;
	}

	// Show the annotation, read-only, at the bottom of the cards in the grid of the plugin
	// browser. Only annotated plugins are visited, so this is cheap enough to run on every
	// change of the grid. It changes the DOM only when a card's text differs.
	private addAnnotationsToBrowserCards(browser: PluginBrowser) {
		const items = browser.items;
		if (!items) return;
		const label = Platform.isMobile ? this.settings.label_mobile : this.settings.label_desktop;

		// Annotated plugins, and cards still showing an annotation that was since deleted.
		const pluginIds = new Set(Object.keys(this.settings.annotations));
		browser.listEl?.querySelectorAll('.plugin-comment-card').forEach((el) => {
			const pluginId = el.getAttribute('data-plugin-id');
			if (pluginId) pluginIds.add(pluginId);
		});

		for (const pluginId of pluginIds) {
			const item = items[pluginId];
			if (!item) continue;
			const cardEl = item.el;
			const existingEl = cardEl.querySelector(':scope > .plugin-comment-card');
			const annotation = this.settings.annotations[pluginId];
			const isShown = this.settings.show_annotation_in_plugin_browser
				&& annotation !== undefined && annotation.desc !== ''
				&& (this.settings.show_annotation_for_uninstalled_plugins || pluginId in this.app.plugins.manifests);

			// Cards are drawn lazily; wait until Obsidian has created the description.
			if (!isShown || !item.descEl) {
				if (existingEl) this.removeBrowserCardAnnotation(existingEl);
				continue;
			}

			// Same Markdown as the annotation in the Community plugins pane (AnnotationControl.renderAnnotation).
			const name = this.app.plugins.manifests[pluginId]?.name ?? item.name ?? pluginId;
			const markdown = (label + annotation.desc).replace(/\$\{plugin_name\}/g, name);
			if (existingEl && existingEl.getAttribute('data-markdown') === markdown) {
				continue;
			}
			if (existingEl) this.removeBrowserCardAnnotation(existingEl);

			const annotationEl = cardEl.createDiv({ cls: 'plugin-comment-card', attr: { 'data-plugin-id': pluginId, 'data-markdown': markdown } });
			const component = new Component();
			component.load();
			this.browserCardComponents.set(annotationEl, component);
			MarkdownRenderer.render(this.app, markdown, annotationEl, '', component).catch((error: unknown) => {
				console.error('[Plugins Annotations] Failed to render the annotation of a plugin card:', error);
			});
		}
	}

	private removeBrowserCardAnnotation(annotationEl: Element) {
		if (annotationEl instanceof HTMLElement) {
			this.browserCardComponents.get(annotationEl)?.unload();
			this.browserCardComponents.delete(annotationEl);
		}
		annotationEl.remove();
	}

	private releaseBrowserCards() {
		this.pluginBrowserObservers.forEach((observer) => observer.disconnect());
		this.pluginBrowserObservers.clear();
		this.browserCardComponents.forEach((component) => component.unload());
		this.browserCardComponents.clear();
	}

	// Insert the annotation below the plugin description and above the buttons.
	private addAnnotationToPluginBrowser(browser: PluginBrowser, item: unknown) {
		if (!this.settings.show_annotation_in_plugin_browser) return;
		if (typeof item !== 'object' || item === null) return;
		const pluginId = (item as { id?: unknown }).id;

		if (typeof pluginId !== 'string') return;
		const manifest = this.app.plugins.manifests[pluginId];
		if (!manifest && !this.settings.show_annotation_for_uninstalled_plugins) return;

		// `showItem` waits for the plugin manifest; skip if another plugin was selected meanwhile.
		if (browser.selectedItemId !== pluginId) return;

		const metaEl = browser.detailsEl?.querySelector('.community-modal-meta');
		if (!metaEl || metaEl.querySelector('.plugin-comment')) return;

		const container = createDiv({ cls: 'plugin-comment plugin-comment-browser' });
		const buttonsEl = metaEl.querySelector('.community-modal-button-container');
		if (buttonsEl) {
			metaEl.insertBefore(container, buttonsEl);
		} else {
			metaEl.appendChild(container);
		}

		const itemName = (item as { name?: unknown }).name;
		const pluginName = manifest ? manifest.name : (typeof itemName === 'string' ? itemName : pluginId);
		new AnnotationControl(this, container, pluginId, pluginName);
	}

	// Obsidian opens every settings tab with `app.setting.openTab(tab)`, which appends the tab's
	// `containerEl` and renders it. For a community plugin, `tab.id` is the plugin id.
	// `containerEl` is the element that scrolls, so the annotation goes inside it, as its first
	// child. Plugins empty `containerEl` when they redraw their settings, so a MutationObserver
	// puts the annotation back whenever it is no longer the first child.
	hookOnPluginSettingsPages() {
		// eslint-disable-next-line @typescript-eslint/no-this-alias -- captures the plugin instance so the patched function below (which has its own `this`) can still reach it
		const self = this;

		const removeMonkeyPatchForOpenTab = around(this.app.setting, {
			openTab: (next: (tab: SettingTab) => void) => {
				return function (this: unknown, tab: SettingTab): void {
					self.stopWatchingSettingsPage();
					next.call(this, tab);
					try {
						self.watchSettingsPage(tab);
					} catch (error) {
						console.error('[Plugins Annotations] Failed to add the annotation to the plugin settings:', error);
					}
				};
			}
		});
		this.register(removeMonkeyPatchForOpenTab);
		this.register(() => this.stopWatchingSettingsPage());
	}

	private watchSettingsPage(tab: SettingTab) {
		if (!this.settings.show_annotation_in_plugin_settings) return;
		const manifest = this.app.plugins.manifests[tab.id];
		if (!manifest || !(this.app.setting.pluginTabs as unknown[]).includes(tab)) return;

		const containerEl = tab.containerEl;
		const placeAnnotation = () => {
			// Some plugins (e.g. Callout Manager) remove the padding of the settings page and draw
			// their own layout: a title bar and, below it, their own scrolling area. When that area
			// is a `.vertical-tab-content`, it has the padding of a standard settings page, and the
			// annotation goes at its top, below the title bar. Otherwise the annotation goes at the
			// top of the page and brings its own padding.
			const isUnpadded = parseFloat(getComputedStyle(containerEl).paddingTop) === 0;
			const innerPage = isUnpadded ? containerEl.querySelector<HTMLElement>('.vertical-tab-content') : null;
			const targetEl = innerPage ?? containerEl;

			const first = targetEl.firstElementChild;
			if (!(first && first.hasClass('plugin-comment-settings-page'))) {
				containerEl.querySelectorAll('.plugin-comment-settings-page').forEach((el) => el.remove());
				const container = createDiv({ cls: 'plugin-comment plugin-comment-settings-page' });
				// Fallback, UNTESTED: meant for a plugin that removes the padding of its settings
				// page but has no `.vertical-tab-content` scrolling area of its own, so the
				// annotation brings the padding of a standard settings page (see
				// `.mod-unpadded-page` in styles.css). So far no installed plugin is known to
				// build its page this way, so this branch has never run.
				if (isUnpadded && !innerPage) {
					container.addClass('mod-unpadded-page');
				}
				targetEl.prepend(container);
				new AnnotationControl(this, container, manifest.id, manifest.name);
			}
			// Watch the scrolling area too, which the plugin may redraw without touching the page.
			if (targetEl !== containerEl) {
				this.settingsPageObserver?.observe(targetEl, { childList: true });
			}
		};

		this.settingsPageObserver = new MutationObserver(placeAnnotation);
		this.settingsPageObserver.observe(containerEl, { childList: true });
		placeAnnotation();
	}

	private stopWatchingSettingsPage() {
		this.settingsPageObserver?.disconnect();
		this.settingsPageObserver = null;
		activeDocument.querySelectorAll('.plugin-comment-settings-page').forEach((el) => el.remove());
	}

	// Adds or removes the annotation on the settings page that is open, after
	// `show_annotation_in_plugin_settings` changes.
	refreshSettingsPageAnnotation(): void {
		this.stopWatchingSettingsPage();
		const activeTab = this.app.setting.activeTab;
		if (activeTab) {
			this.watchSettingsPage(activeTab);
		}
	}

    hookOnInstallAndUninstallPlugins() {
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- captures the plugin instance so the patched functions below (which have their own `this`) can still reach it
        const self = this;

        // Monkey patch for uninstallPlugin
        const removeMonkeyPatchForPlugins = around(this.app.plugins, {
            uninstallPlugin: (next: (pluginId: string) => Promise<void>) => {
                return async function (this: Plugins, pluginId: string): Promise<void> {
                    await next.call(this, pluginId);
                    // Triggered when pluginId has been uninstalled
                    if (self.settings.automatic_remove && Object.prototype.hasOwnProperty.call(self.settings.annotations, pluginId)) {
                        // If automatic_remove is enabled and there is an annotation, remove the annotation 
                        self.removeAnnotation(pluginId);
                        self.debouncedSaveAnnotations();
                    }
                };
            },
            installPlugin: (next: (repo: string, version: string, manifest: PluginManifest) => Promise<void>) => {
                return async function (this: Plugins, repo: string, version: string, manifest: PluginManifest): Promise<void> {
                    await next.call(this, repo, version, manifest);
                    self.pluginNameToIdMap[manifest.name] = manifest.id;
                };
            },
        });

        // Register the patch to ensure it gets cleaned up
        this.register(removeMonkeyPatchForPlugins);
    }

    removeAnnotation(pluginId: string) {
        delete this.settings.annotations[pluginId];
        this.sortedPluginIds = this.sortedPluginIds.filter(item => item !== pluginId);
    }

    modifyAnnotation(pluginId: string, annotation: PluginAnnotation) {
        const alreadyExisted = Object.prototype.hasOwnProperty.call(this.settings.annotations, pluginId);
        this.settings.annotations[pluginId] = annotation;
        if(!alreadyExisted) this.sortPluginAnnotationsByName();
    }

    sortPluginAnnotationsByName() {
        this.sortedPluginIds = sortAnnotations(this.settings.annotations);
    }

    listenForThemeChange(tabContainer: HTMLElement) {
        // If observer is already installed, return immediately to avoid duplicates
        if (this.themeObserver) return;

        // Obsidian sets 'theme-dark' or 'theme-light' on document.body; observe class
        // attribute changes so GitHub icons update whenever the user switches themes,
        // regardless of the OS-level color scheme.
        this.themeObserver = new MutationObserver(() => {
            const isDarkMode = activeDocument.body.classList.contains('theme-dark');
            const githubIcons = tabContainer.querySelectorAll(
                'div.setting-item > div.setting-item-control > div.github-icon'
            );
            // Update each icon to match the new theme
            githubIcons.forEach((icon) => {
                setSvgIcon(icon, isDarkMode ? svg_github_dark : svg_github_light);
            });
        });

        // Watch only the 'class' attribute to minimise observer overhead
        this.themeObserver.observe(activeDocument.body, { attributes: true, attributeFilter: ['class'] });
    }

    // Locate the control area of the "Installed plugins" group heading, where the lock
    // icon lives. This tab renders several group headings, so we target the installed-plugins
    // group (`.setting-group.mod-list`) specifically rather than the first heading found.
    private findInstalledPluginsHeadingControl(containerEl: HTMLElement): Element | null {
        const group = containerEl.querySelector('.setting-group.mod-list');
        return group ? group.querySelector('.setting-item-heading .setting-item-control') : null;
    }

    async addLockIcon(containerEl: HTMLElement) {
        // Add new icon to the existing icons container
        const headingContainer = this.findInstalledPluginsHeadingControl(containerEl);
        if (headingContainer) {
            // Idempotent: skip if a lock icon is already present in this heading.
            if (this.lockIcon && this.lockIcon.isConnected && headingContainer.contains(this.lockIcon)) {
                return;
            }

            // createDiv() appends to the heading as it creates the icon, which is where
            // it was being placed at the end of this block anyway.
            this.lockIcon = headingContainer.createDiv({ cls: ['clickable-icon', 'extra-setting-button'] });

            const lockIcon = this.lockIcon;
            
            if(this.settings.editable) {
                lockIcon.setAttribute('aria-label', 'Click to lock personal annotations');
                setLockIcon(lockIcon, true);
            } else {
                lockIcon.setAttribute('aria-label', 'Click to be able to edit personal annotations');
                setLockIcon(lockIcon, false);
            }

            lockIcon.addEventListener('click', (event:MouseEvent) => {
                this.settings.editable = !this.settings.editable;
                
                this.debouncedSaveAnnotations();
                if(this.settings.editable) {
                    lockIcon.setAttribute('aria-label', 'Click to lock personal annotations');
                    setLockIcon(lockIcon, true);
                } else {
                    lockIcon.setAttribute('aria-label', 'Click to unlock personal annotations');
                    setLockIcon(lockIcon, false);

                }
                const plugins = containerEl.querySelectorAll('.plugin-comment-annotation');
                plugins.forEach((div:Element) => {
                    if (div.instanceOf(HTMLDivElement)) {
                        if(this.settings.editable) {
                            div.contentEditable = 'true';
                            div.classList.add('plugin-comment-annotation-editable');
                        } else {
                            div.contentEditable = 'false';
                            div.classList.remove('plugin-comment-annotation-editable');
                        }
                    }
                });

                // Select all div elements that have both 'plugin-comment' and 'plugin-comment-placeholder' classes
                const placeholders = activeDocument.querySelectorAll<HTMLDivElement>(!this.settings.editable ? 'div.plugin-comment.plugin-comment-placeholder' : 'div.plugin-comment.plugin-comment-hidden');

                // Loop through each plugin for which the placeholder is shown
                placeholders.forEach((el) => {
                    if(this.settings.editable) {
                        // Add the 'plugin-comment-placeholder' class
                        el.classList.add('plugin-comment-placeholder');
                        // Remove the 'plugin-comment-hidden' class
                        el.classList.remove('plugin-comment-hidden');   
                    } else {
                        // Add the 'plugin-comment-hidden' class
                        el.classList.add('plugin-comment-hidden');
                        // Remove the 'plugin-comment-placeholder' class
                        el.classList.remove('plugin-comment-placeholder');  
                    }
                });
            });
        }
    }

    removeLockIcon() {
        if(this.lockIcon) {
            this.lockIcon.remove();
            this.lockIcon = null;
        }
    }

    removeGitHubIcons() {
        // Remove any GitHub icons currently in the tab. We query the DOM (rather than rely
        // solely on the tracked list) so icons re-created by Obsidian's render reconciliation
        // are also cleaned up.
        if (this.communityPluginTab) {
            this.communityPluginTab.containerEl.querySelectorAll('.github-icon').forEach((iconEl:Element) => {
                iconEl.remove();
            });
        }
        this.listGitHubIcons.forEach((iconEl:Element) => {
            iconEl.remove();
        });
        this.listGitHubIcons = [];
    }

    async loadCommunityPluginsJson() {
        // If the user decided not to show the GitHub icons, then avoid running this function
        if(!this.settings.show_github_icons) return;

        // If it was already loaded, we just return without fetching a new json
        if(Object.keys(this.community_plugins).length>0) return;

        try {
            // Fetch the JSON data from the URL
            const response = await requestUrl({
                url: 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugins.json',
                throw: false,
            });

            // Check if the response is OK (status code 200-299)
            if (response.status < 200 || response.status >= 300) {
                // throw new Error(`Failed to fetch: ${response.status}`);
                return;
            }

            // Parse the JSON data
            const pluginsData = response.json as CommunityPluginInfo[];

            this.community_plugins = pluginsData.reduce((acc:CommunityPluginInfoDict, plugin:CommunityPluginInfo) => {
                acc[plugin.id] = plugin;
                return acc;
                }, {} as CommunityPluginInfoDict);

        } catch (error) {
            console.error('Error loading community plugins JSON:', error);            
        }
    }

	// Extract the plugin name from a `.setting-item-name` element. Newer Obsidian appends
	// version/author <span>s to this element, so we read only the leading text node(s)
	// rather than `textContent` (which would include the version and author).
	private extractPluginName(nameEl: Element): string {
		let text = '';
		nameEl.childNodes.forEach((node: ChildNode) => {
			if (node.nodeType === Node.TEXT_NODE) {
				text += node.textContent ?? '';
			}
		});
		return text.trim();
	}

	addAnnotation(pluginDOMElement: Element, pluginId?: string) {
		if (!pluginId) {
			// No id supplied (e.g. bulk re-scan): derive it from the displayed plugin name.
			const pluginNameDiv = pluginDOMElement.querySelector('.setting-item-name');
			const pluginName = pluginNameDiv ? this.extractPluginName(pluginNameDiv) : null;

			if (!pluginName) {
				console.warn('Plugin name not found');
				return;
			}

			pluginId = this.pluginNameToIdMap[pluginName];
		}

		if (!pluginId) {
			console.warn('Plugin ID not found for the plugin row.');
			return;
		}

		// Use the canonical name from the installed manifests (falls back to the id).
		const pluginName = this.pluginIdToNameMap[pluginId] ?? pluginId;

		const settingItemInfo = pluginDOMElement.querySelector('.setting-item-info');
		if (settingItemInfo) {
			const descriptionDiv = settingItemInfo.querySelector('.setting-item-description');
			if (descriptionDiv) {
				const commentDiv = descriptionDiv.querySelector('.plugin-comment');
				if (!commentDiv) {
					const annotation_container = descriptionDiv.createDiv({ cls: 'plugin-comment' });

                    const annotationControl = new AnnotationControl(this,annotation_container,pluginId,pluginName);                       

					if(this.settings.show_github_icons) {
						// Get the repository of the plugin
						const community_plugins = this.community_plugins[pluginId];
						const repo = community_plugins ? community_plugins.repo : undefined;
						if (repo) {
							const controlDiv = pluginDOMElement.querySelector('.setting-item-control');
							if(controlDiv) {
								{
									// Read Obsidian's active theme from activeDocument.body at render time
									const isDarkMode = activeDocument.body.classList.contains('theme-dark');
									const gitHubIcon = annotationControl.addGitHubIcon(controlDiv,repo, isDarkMode);
									if(gitHubIcon) this.listGitHubIcons.push(gitHubIcon);
								}
							}
						}
					}
				}
			}
		}
	}

    addAnnotations() {
        if(this.communityPluginTab===undefined) {
            console.warn("Annotations could not be added because the community plugin pane was not detected.")
            return;
        }

        const containerEl = this.communityPluginTab.containerEl;
        // The installed plugins are rendered inside `.setting-group.mod-list`; its
        // `.setting-items` element holds the individual plugin rows.
        const pluginsContainer = containerEl.querySelector('.setting-group.mod-list .setting-items');
        if (!pluginsContainer) {
            console.warn("Annotations could not be added because the installed-plugins list was not detected.")
            return;
        }

        // Only iterate direct plugin rows, skipping the group heading (also a `.setting-item`).
        const pluginDOMElements = pluginsContainer.querySelectorAll(':scope > .setting-item:not(.setting-item-heading)');
        pluginDOMElements.forEach(pluginDOMElement => {
            this.addAnnotation(pluginDOMElement);
        });
    }

    registerAnnotationControl(control: AnnotationControl) {
        // Sweep before tracking a new one, so panes that re-render repeatedly cannot
        // grow this list without bound.
        this.releaseDetachedAnnotationControls();
        this.annotationControls.push(control);
    }

    // Unloads the controls whose annotation is no longer in the document and forgets
    // them; the ones still on screen are left alone.
    private releaseDetachedAnnotationControls() {
        this.annotationControls = this.annotationControls.filter((control:AnnotationControl) => {
            if (!control.isDetached) return true;
            control.unload();
            return false;
        });
    }

    private unloadAllAnnotationControls() {
        this.annotationControls.forEach((control:AnnotationControl) => {
            control.unload();
        });
        this.annotationControls = [];
    }

    removeCommentsFromTab() {
        if (this.communityPluginTab) {
            const commentElements = this.communityPluginTab.containerEl.querySelectorAll('.plugin-comment');
            commentElements.forEach(element => {
                element.remove();
            });
        }
        // The elements above are gone, so their controls are now detached.
        this.releaseDetachedAnnotationControls();
    }

    removeHandleThemeChangeListener() {
        // Disconnect and release the MutationObserver used for theme detection
        if (this.themeObserver) {
            this.themeObserver.disconnect();
            this.themeObserver = null;
        }
    }

    onunload() {
        // console.log('Unloading Plugins Annotations');

        // Remove all comments
        this.removeCommentsFromTab();

        // Remove icons
        this.removeLockIcon();

        // Remove listner to theme change
        this.removeHandleThemeChangeListener();

        // Remove GitHub icons
        this.removeGitHubIcons();

        // Release the annotation controls still holding rendered Markdown components,
        // including any whose annotation is still attached to a settings pane.
        this.unloadAllAnnotationControls();
    }

    getUninstalledPlugins(): PluginAnnotationDict {
        const installedPluginIds = new Set(Object.keys(this.app.plugins.manifests));
        const uninstalledPlugins: PluginAnnotationDict = {};

        for (const pluginId of this.sortedPluginIds) {
            if (!installedPluginIds.has(pluginId)) {
                uninstalledPlugins[pluginId] = this.settings.annotations[pluginId];
            }
        }
        return uninstalledPlugins;
    }
}
