// Types for Audiobookshelf plugins that use plugin API version 1 ("apiVersion": 1 in manifest.json).
//
// Use them from JavaScript with JSDoc. In index.js:
//
//   // @ts-check
//   /** @type {import('./sdk/audiobookshelf-plugin').PluginHooks} */
//   module.exports = {
//     init: async (context) => {}
//   }
//
// The types describe the stable plugin API. `context.internals`, which only plugins with the
// "fullAccess" permission get, is not typed: it can change in any server release.
// See docs/plugins/README.md in the Audiobookshelf repository for what each hook and value does.

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }

/** Values of a settings form or a prompt, by field name: strings, numbers, booleans, null, or lists of strings */
export type FormValues = Record<string, any>

// ---------------------------------------------------------------------------
// manifest.json
// ---------------------------------------------------------------------------

export type ExtensionTarget = 'item.detail.actions' | 'item.card.actions' | 'item.detail.panel' | 'episode.actions' | 'library.toolbar.actions' | 'series.actions' | 'author.actions'
/** Targets of extensions that run onAction */
export type ActionExtensionTarget = Exclude<ExtensionTarget, PanelExtensionTarget>
/** Targets of extensions that show a panel filled by onPanel */
export type PanelExtensionTarget = 'item.detail.panel'
export type AccountType = 'root' | 'admin' | 'user' | 'guest'
/** Who can open a page or call a route: every user, admins and the root user, or only the root user */
export type Access = 'user' | 'admin' | 'root'
export type RouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type FormFieldType = 'text' | 'textarea' | 'password' | 'number' | 'checkbox' | 'select' | 'library' | 'user' | 'tags' | 'section'

/** Show a field only when an earlier field in the same form has one of these values */
export interface FormFieldCondition {
  /** Name of an earlier field that is not a password */
  field: string
  equals: string | number | boolean | Array<string | number | boolean>
}

interface FormFieldBase {
  /** Key of the value: a letter, then up to 63 letters, numbers, "_" and "-" */
  name: string
  label: string
  labelKey?: string
  /** Help text shown under the field */
  description?: string | null
  descriptionKey?: string
  placeholder?: string | null
  placeholderKey?: string
  /** A required checkbox must be checked, and a required list must have a value */
  required?: boolean
  showIf?: FormFieldCondition | null
}

export interface TextFormField extends FormFieldBase {
  /** Saved password values are never sent back to the browser */
  type: 'text' | 'textarea' | 'password'
  default?: string | null
  /** Longest value accepted, up to 100000. Defaults to 10000. */
  maxLength?: number
  minLength?: number
  /** A JavaScript regular expression (with the "u" flag) that the whole value must match */
  pattern?: string
}

export interface NumberFormField extends FormFieldBase {
  type: 'number'
  default?: number | null
  min?: number
  max?: number
}

export interface CheckboxFormField extends FormFieldBase {
  type: 'checkbox'
  default?: boolean | null
}

export interface SelectFormFieldOption {
  value: string
  label: string
  labelKey?: string
}

export interface SelectFormField extends FormFieldBase {
  type: 'select'
  /** Options, or strings used as value and label */
  options: Array<string | SelectFormFieldOption>
  /** Pick several values: the value is a list */
  multiple?: boolean
  /** With multiple: most values in the list, up to 1000. Defaults to 100. */
  maxItems?: number
  default?: string | string[] | null
}

export interface EntityFormField extends FormFieldBase {
  /** A library id, or a user id. "user" fields are only allowed in "config", the settings for admins. */
  type: 'library' | 'user'
  multiple?: boolean
  maxItems?: number
}

export interface TagsFormField extends FormFieldBase {
  /** A list of strings that users type in, at most 200 characters each */
  type: 'tags'
  maxItems?: number
  default?: string[] | null
}

/** A heading that groups the fields after it. Has no value. */
export interface SectionFormField {
  type: 'section'
  label: string
  labelKey?: string
  description?: string | null
  descriptionKey?: string
  /** Hides all fields up to the next section */
  showIf?: FormFieldCondition | null
}

export type FormField = TextFormField | NumberFormField | CheckboxFormField | SelectFormField | EntityFormField | TagsFormField | SectionFormField

export interface ConfigForm {
  /** Shown above the form */
  description?: string | null
  descriptionKey?: string
  formFields?: FormField[]
}

export interface ExtensionPrompt {
  /** Shown in a modal before the action runs */
  message?: string | null
  messageKey?: string
  formFields?: FormField[]
}

export interface ActionExtension {
  /** Passed to onAction as actionName. Unique within the plugin. */
  name: string
  target: ActionExtensionTarget
  label: string
  labelKey?: string
  prompt?: ExtensionPrompt | null
  /** Only these account types see and can run the action. "admin" does not include "root": list both. */
  restrictToAccountTypes?: AccountType[] | null
}

export interface PanelExtension {
  /** Passed to onPanel as extensionName. Unique within the plugin. */
  name: string
  target: PanelExtensionTarget
  /** Default title of the panel */
  label: string
  labelKey?: string
  restrictToAccountTypes?: AccountType[] | null
}

export type Extension = ActionExtension | PanelExtension

export interface ManifestPage {
  name: string
  /** Shown in the menu and as the default title */
  label: string
  labelKey?: string
  /** A Material Symbols icon name, like "bar_chart" */
  icon?: string | null
  /** Defaults to "admin" */
  access?: Access
  /**
   * An .html file in the plugin's "ui" folder, like "chart.html". The web app shows it in a sandboxed frame
   * instead of calling onPage. Needs the "htmlPages" permission.
   */
  html?: string | null
}

export interface ManifestJob {
  /** Passed to onJob as jobName */
  name: string
  label: string
  labelKey?: string
  description?: string | null
  descriptionKey?: string
  /** Cron expression with 5 fields (minute hour day month weekday), in the server's time zone, e.g. "0 3 * * *" */
  schedule: string
}

export interface ManifestRoute {
  method: RouteMethod
  /** "/", or segments that each start with "/": letters, numbers, "-", "_", "." and "~", or a ":name" parameter */
  path: string
  /** Defaults to "admin" */
  access?: Access
}

export interface ManifestMetadataProvider {
  /** Passed to onMetadataSearch as providerName */
  name: string
  /** Shown in Match, cover search and the library settings */
  label: string
  mediaType?: 'book'
}

/** A host name or IP address with an optional port ("api.example.com", "*.example.com", "localhost:8080", "[::1]"), "*" for any host, or the host of the URL saved in a text field of "config" */
export type NetworkHost = string | { configField: string }

export interface Permissions {
  /** Hosts the plugin can connect to */
  network?: NetworkHost[]
  /** Server events the plugin can handle with context.events.on */
  events?: ServerEventName[]
  /** Read any library item with context.libraryItems.get */
  libraryItems?: boolean
  /** Look up any user with context.users.get */
  users?: boolean
  /** Run inside the server process, with context.internals and full access to the server. Includes every other permission. */
  fullAccess?: boolean
  /** Show pages with the plugin's own HTML and scripts ("html" in "pages"), in a sandboxed frame */
  htmlPages?: boolean
}

export interface PluginManifest {
  /** Path or URL of manifest.schema.json, for editors. The server ignores it. */
  $schema?: string
  /** A UUID that identifies the plugin. Generate it once and never change it. */
  id: string
  name: string
  /** semver version, e.g. "1.0.0" */
  version: string
  /** 1 for the plugin API these types describe */
  apiVersion?: 0 | 1 | null
  owner?: string | null
  description?: string | null
  descriptionKey?: string
  repositoryUrl?: string | null
  documentationUrl?: string | null
  /** semver range, e.g. ">=2.39.0". The plugin does not start on other server versions. */
  requiredServerVersion?: string | null
  permissions?: Permissions | null
  /** Settings form for admins */
  config?: ConfigForm | null
  /** Settings form each user fills in for themselves. No "user" fields. */
  userConfig?: ConfigForm | null
  extensions?: Extension[] | null
  pages?: ManifestPage[] | null
  jobs?: ManifestJob[] | null
  routes?: ManifestRoute[] | null
  metadataProviders?: ManifestMetadataProvider[] | null
  /** Translations by language code, e.g. { "de": { "LabelName": "Name" } } */
  localization?: Record<string, Record<string, string>> | null
}

// ---------------------------------------------------------------------------
// Server data, as plain JSON in the format of the API
// ---------------------------------------------------------------------------

export interface BookMetadata {
  title: string | null
  titleIgnorePrefix?: string
  subtitle: string | null
  authors: Array<{ id: string; name: string }>
  narrators: string[]
  series: Array<{ id: string; name: string; sequence: string | null }>
  genres: string[]
  publishedYear: string | null
  publishedDate: string | null
  publisher: string | null
  description: string | null
  descriptionPlain?: string | null
  isbn: string | null
  asin: string | null
  language: string | null
  explicit: boolean
  abridged: boolean
  authorName?: string
  authorNameLF?: string
  narratorName?: string
  seriesName?: string
  [key: string]: unknown
}

export interface PodcastMetadata {
  title: string | null
  titleIgnorePrefix?: string
  author: string | null
  description: string | null
  releaseDate: string | null
  genres: string[]
  feedUrl: string | null
  imageUrl: string | null
  itunesPageUrl: string | null
  itunesId: string | null
  itunesArtistId: string | null
  explicit: boolean
  language: string | null
  type: string | null
  [key: string]: unknown
}

export interface PodcastEpisode {
  id: string
  libraryItemId: string
  podcastId: string
  index: number | null
  season: string | null
  episode: string | null
  episodeType: string | null
  title: string | null
  subtitle: string | null
  description: string | null
  pubDate: string | null
  publishedAt: number | null
  duration?: number
  size?: number
  [key: string]: unknown
}

export interface BookMedia {
  id: string
  libraryItemId: string
  metadata: BookMetadata
  coverPath: string | null
  tags: string[]
  [key: string]: unknown
}

export interface PodcastMedia {
  id: string
  libraryItemId: string
  metadata: PodcastMetadata
  coverPath: string | null
  tags: string[]
  episodes: PodcastEpisode[]
  [key: string]: unknown
}

/** A library item as the API returns it (expanded). Not every key is typed. */
export type LibraryItem = {
  id: string
  ino: string | null
  libraryId: string
  folderId: string
  path: string
  relPath: string
  isFile: boolean
  addedAt: number
  updatedAt: number
  isMissing: boolean
  isInvalid: boolean
  size: number | null
  [key: string]: unknown
} & ({ mediaType: 'book'; media: BookMedia } | { mediaType: 'podcast'; media: PodcastMedia })

export interface Library {
  id: string
  name: string
  mediaType: 'book' | 'podcast'
  folders: Array<{ id: string; fullPath: string; libraryId: string; [key: string]: unknown }>
  [key: string]: unknown
}

export interface Series {
  id: string
  name: string
  description: string | null
  libraryId: string
  [key: string]: unknown
}

export interface Author {
  id: string
  name: string
  asin: string | null
  description?: string | null
  libraryId: string
  [key: string]: unknown
}

export interface PluginUser {
  id: string
  username: string
  type: AccountType
}

/** The user a hook runs for */
export interface PluginHookUser extends PluginUser {
  /** What the user can do on the server. Check these before you change something for them. */
  permissions: { update: boolean; delete: boolean; download: boolean; upload: boolean }
}

export interface MediaProgress {
  id: string
  userId: string
  libraryItemId: string | null
  /** Set for podcast episodes */
  episodeId: string | null
  mediaItemId: string
  mediaItemType: 'book' | 'podcastEpisode'
  duration: number
  /** From 0 to 1 */
  progress: number
  currentTime: number
  isFinished: boolean
  hideFromContinueListening: boolean
  ebookLocation: string | null
  ebookProgress: number | null
  lastUpdate: number
  startedAt: number
  finishedAt: number | null
}

/** Device details, which include the IP address, are left out */
export interface PlaybackSession {
  id: string
  userId: string
  libraryId: string
  libraryItemId: string
  bookId: string | null
  episodeId: string | null
  mediaType: 'book' | 'podcast'
  displayTitle: string
  displayAuthor: string
  duration: number
  playMethod: number
  mediaPlayer: string
  timeListening: number
  startTime: number
  currentTime: number
  startedAt: number
  updatedAt: number
}

// ---------------------------------------------------------------------------
// Server events
// ---------------------------------------------------------------------------

export interface ServerEventPayloads {
  'libraryItem.added': { libraryItem: LibraryItem }
  'libraryItem.updated': { libraryItem: LibraryItem }
  'libraryItem.removed': { libraryItem: { id: string; libraryId: string } }
  'podcastEpisode.downloaded': { podcastEpisode: PodcastEpisode & { libraryItem: LibraryItem }; isAutoDownload: boolean }
  'library.scanFinished': {
    libraryId: string
    libraryName: string
    status: 'completed' | 'canceled' | 'failed'
    results: { added: number; updated: number; missing: number; elapsed: number; text: string }
  }
  'mediaProgress.updated': { mediaProgress: MediaProgress }
  'mediaProgress.finished': { mediaProgress: MediaProgress }
  'playbackSession.started': { playbackSession: PlaybackSession }
  'playbackSession.closed': { playbackSession: PlaybackSession }
  'user.login': { user: PluginUser }
}

export type ServerEventName = keyof ServerEventPayloads

// ---------------------------------------------------------------------------
// The context passed to hooks
// ---------------------------------------------------------------------------

/** Key-value storage kept in the database. Values must be JSON. */
export interface PluginStorage {
  /** A copy of the stored value, or undefined */
  get<T = any>(key: string): T | undefined
  /** A copy of all stored values */
  getAll(): Record<string, any>
  /** Store a JSON value. undefined deletes the key. Keys are 1 to 200 characters, and all values together at most 1,048,576 characters of JSON. */
  set(key: string, value: unknown): Promise<void>
  /**
   * Set the value that `fn` makes from the stored value, with no other write to the key in between. Use it when the new
   * value depends on the old one: `get` returns the old value until a `set` is saved, so hooks and event handlers that
   * run at the same time overwrite each other with `get` and `set`. `fn` cannot be async. Returning undefined deletes the key.
   */
  update<T = any>(key: string, fn: (value: T | undefined) => T | undefined): Promise<void>
  delete(key: string): Promise<void>
}

export interface PluginLog {
  debug(...args: unknown[]): void
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface PluginInfo {
  id: string
  name: string
  version: string
  /** Absolute path of the plugin folder */
  path: string
  /** The plugin is in the development plugins folder */
  isDev: boolean
  /** A folder for the plugin's files, kept when the plugin is updated */
  dataPath: string
}

export interface PluginEvents {
  /** The names of all server events */
  readonly names: readonly ServerEventName[]
  /**
   * Run handler after a server event that is in "permissions.events". Returns a function that removes the handler.
   * Only while the plugin starts or runs: handlers are removed when it stops.
   */
  on<K extends ServerEventName>(name: K, handler: (payload: ServerEventPayloads[K]) => unknown): () => void
}

export interface PluginUsersApi<UserConfig extends FormValues = FormValues> {
  /** Needs the "users" permission */
  get(id: string): Promise<(PluginUser & { isActive: boolean }) | null>
  /** The user's settings for the plugin, with defaults. null for an unknown user. */
  getConfig(userId: string): Promise<UserConfig | null>
  /** The active users who saved settings for the plugin */
  listWithConfig(): Promise<Array<{ user: PluginUser; config: UserConfig }>>
  /** The plugin's storage for a user. Throws for an unknown user. */
  storage(userId: string): Promise<PluginStorage>
}

/** The context every hook gets */
export interface PluginContext<Config extends FormValues = FormValues, UserConfig extends FormValues = FormValues> {
  readonly apiVersion: 1
  readonly plugin: PluginInfo
  /** Writes to the server log, prefixed with the plugin name, and to the plugin's log on its settings page */
  readonly log: PluginLog
  readonly events: PluginEvents
  readonly storage: PluginStorage
  /** A copy of the saved settings, passwords included */
  getConfig(): Config
  readonly libraryItems: {
    /** The library item as the API returns it, or null. Needs the "libraryItems" permission. */
    get(
      id: string,
      options?: {
        /** Return null for items this user cannot access. Pass context.user.id when you show the item to them. */
        userId?: string
      }
    ): Promise<LibraryItem | null>
  }
  readonly users: PluginUsersApi<UserConfig>
  /** Aborts when the hook times out or the plugin stops. Pass it to fetch and other calls that take an AbortSignal. */
  readonly signal?: AbortSignal
  /** Only with the "fullAccess" permission. Server internals: not stable, they can change in any release. */
  readonly internals?: unknown
}

/** The context of hooks that run for a user */
export interface UserHookContext<Config extends FormValues = FormValues, UserConfig extends FormValues = FormValues> extends PluginContext<Config, UserConfig> {
  readonly signal: AbortSignal
  /** The user who ran the action, opened the page, sent the request or saved their settings */
  readonly user: PluginHookUser
  /** That user's settings for the plugin, with defaults for fields they never saved */
  readonly userConfig: UserConfig
  /** The plugin's storage for that user */
  readonly userStorage: PluginStorage
}

/** The context of onAction: the user, and what the extension is used on (see the extension targets) */
export interface ActionContext<Config extends FormValues = FormValues, UserConfig extends FormValues = FormValues> extends UserHookContext<Config, UserConfig> {
  /** For item.* targets, and the podcast for episode.actions. null for other targets. */
  readonly libraryItem: LibraryItem | null
  /** For episode.actions */
  readonly episode?: PodcastEpisode
  /** For library.toolbar.actions */
  readonly library?: Library
  /** For series.actions */
  readonly series?: Series
  /** For series.actions: the ids of the books in the series that the user can access */
  readonly libraryItemIds?: string[]
  /** For author.actions */
  readonly author?: Author
}

/** The context of onPanel */
export interface PanelContext<Config extends FormValues = FormValues, UserConfig extends FormValues = FormValues> extends UserHookContext<Config, UserConfig> {
  readonly libraryItem: LibraryItem
}

/** The context of hooks that run for no user: onConfigSave, onJob and onMetadataSearch */
export interface HookContext<Config extends FormValues = FormValues, UserConfig extends FormValues = FormValues> extends PluginContext<Config, UserConfig> {
  readonly signal: AbortSignal
}

// ---------------------------------------------------------------------------
// What hooks return
// ---------------------------------------------------------------------------

/** Return { message } to show a message, or { error } to fail */
export type HookResult = { message?: string | null; error?: string | null } | void | null | undefined

/** Content of an item page panel. Shown as plain text. Return null to show nothing. */
export interface Panel {
  /** Up to 200 characters. Defaults to the extension label. */
  title?: string | null
  /** Up to 10000 characters. Line breaks are kept. */
  text?: string | null
  /** Up to 100 rows */
  rows?: Array<{ label: string; value: string | number | boolean | null }>
  /** Up to 20 links, with http(s) URLs. They open in a new tab. */
  links?: Array<{ label: string; url: string }>
}

export type CellValue = string | number | boolean | null | undefined

export interface PageAction {
  /** Passed to onPageAction as actionName. Unique on the page. */
  name: string
  label: string
  style?: 'primary' | 'success' | 'error'
  /** A message the user must accept before the action runs */
  confirm?: string | null
}

export interface PageButton extends PageAction {
  /** Passed to onPageAction as data */
  data?: Record<string, JsonValue> | null
}

export interface HeadingBlock {
  type: 'heading'
  text: string
}

export interface TextBlock {
  type: 'text'
  /** Line breaks are kept */
  text: string
  style?: 'normal' | 'muted' | 'success' | 'warning' | 'error'
}

export interface StatsBlock {
  type: 'stats'
  /** Shown as tiles. Up to 20. */
  items: Array<{ label: string; value: CellValue }>
}

export interface TableRow {
  /** Required and unique when the table has row actions. Passed to onPageAction as data.rowId. */
  id?: string
  [columnKey: string]: CellValue
}

export interface TableBlock {
  type: 'table'
  /** Up to 20 */
  columns: Array<{ key: string; label: string }>
  /** Up to 500, with a value for each column key */
  rows?: TableRow[]
  /** Buttons on each row. Up to 5. */
  rowActions?: PageAction[]
  /** Shown when there are no rows */
  emptyText?: string | null
}

export interface LinksBlock {
  type: 'links'
  /** http(s) URLs, opened in a new tab */
  links: Array<{ label: string; url: string }>
}

export interface FormBlock {
  type: 'form'
  /** Passed to onPageAction as actionName when the form is submitted */
  name: string
  formFields: FormField[]
  /** Values to show in the fields. Password fields always start empty. */
  values?: FormValues | null
  submitLabel?: string | null
}

export interface ButtonsBlock {
  type: 'buttons'
  /** Up to 10 */
  buttons: PageButton[]
}

export type PageBlock = HeadingBlock | TextBlock | StatsBlock | TableBlock | LinksBlock | FormBlock | ButtonsBlock

/** What onPage returns */
export interface PageContent {
  /** Defaults to the page label */
  title?: string | null
  /** Up to 100 blocks */
  blocks?: PageBlock[]
}

export interface PageRequest {
  /** The language of the web client, such as "de", or null */
  language: string | null
}

/** What onPageAction gets as data: the form values, the button's data, or { rowId } for a row action */
export type PageActionData = FormValues

export interface RouteRequest {
  method: RouteMethod
  /** The path after /api/plugins/{plugin id}/routes */
  path: string
  /** The matched path from the manifest */
  route: string
  /** Values of the route's :name parameters */
  params: Record<string, string>
  query: Record<string, any>
  /** The parsed JSON or form body, or null */
  body: any
  /** Request headers, without Authorization and Cookie */
  headers: Record<string, string>
}

/** Return { status, body }: body is sent as JSON, status defaults to 200. Return nothing for 204 No Content. */
export type RouteResponse = { status?: number; body?: unknown } | void | null | undefined

export interface MetadataSearchQuery {
  title: string
  author: string | null
  isbn: string | null
  asin: string | null
  mediaType: 'book'
}

/** A match in the format of custom metadata providers. Up to 50 matches are used. */
export interface MetadataMatch {
  title?: string
  subtitle?: string
  author?: string
  narrator?: string
  publisher?: string
  publishedYear?: string
  /** HTML is cleaned of unsafe tags */
  description?: string
  /** URL of a cover image */
  cover?: string
  isbn?: string
  asin?: string
  genres?: string[]
  tags?: string[]
  series?: Array<{ series: string; sequence?: string }>
  language?: string
  /** In minutes */
  duration?: number
}

type MaybePromise<T> = T | Promise<T>

// ---------------------------------------------------------------------------
// Hooks: what index.js exports
// ---------------------------------------------------------------------------

/**
 * The hooks a plugin exports from index.js. `init` is required. A plugin must also export the hooks its manifest needs:
 * onAction for action extensions, onPanel for panels, onPage for pages, onJob for jobs, onRequest for routes and
 * onMetadataSearch for metadata providers.
 *
 * Config and UserConfig are the types of the plugin's settings and of each user's settings.
 */
export interface PluginHooks<Config extends FormValues = FormValues, UserConfig extends FormValues = FormValues> {
  /** When the plugin starts: at server start, and when it is enabled, reloaded or updated. 30 seconds, or the plugin fails. */
  init(context: PluginContext<Config, UserConfig>): MaybePromise<void>
  /** When the plugin stops. 10 seconds, then the plugin is stopped anyway. */
  shutdown?(context: PluginContext<Config, UserConfig>): MaybePromise<void>
  /** When a user runs an action extension. data holds the validated prompt values. */
  onAction?(context: ActionContext<Config, UserConfig>, actionName: string, target: ActionExtensionTarget, data: FormValues): MaybePromise<HookResult>
  /** When an admin saves the settings while the plugin runs, before they are saved. Return { error } to reject them. */
  onConfigSave?(context: HookContext<Config, UserConfig>, config: Config): MaybePromise<HookResult>
  /** When the item page shows a panel extension */
  onPanel?(context: PanelContext<Config, UserConfig>, extensionName: string, target: PanelExtensionTarget): MaybePromise<Panel | null | undefined>
  /** On the schedule of a job, or when an admin runs it. Up to 1 hour. */
  onJob?(context: HookContext<Config, UserConfig>, jobName: string): MaybePromise<HookResult>
  /** For requests to the plugin's API routes */
  onRequest?(context: UserHookContext<Config, UserConfig>, request: RouteRequest): MaybePromise<RouteResponse>
  /** When a user searches with one of the plugin's metadata providers */
  onMetadataSearch?(context: HookContext<Config, UserConfig>, providerName: string, query: MetadataSearchQuery): MaybePromise<MetadataMatch[] | null | undefined>
  /** When a user saves their settings while the plugin runs. context.userConfig still holds the previous settings. Return { error } to reject them. */
  onUserConfigSave?(context: UserHookContext<Config, UserConfig>, values: UserConfig): MaybePromise<HookResult>
  /** When a user opens one of the plugin's pages, and before each action on it */
  onPage?(context: UserHookContext<Config, UserConfig>, pageName: string, request: PageRequest): MaybePromise<PageContent>
  /** When a user submits a form or clicks a button or row action on a page */
  onPageAction?(context: UserHookContext<Config, UserConfig>, pageName: string, actionName: string, data: PageActionData): MaybePromise<HookResult>
}
