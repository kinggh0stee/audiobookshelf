# Plugins (experimental)

Plugins add features to Audiobookshelf that do not belong in the core server. This implements the design proposed in [discussion #3744](https://github.com/advplyr/audiobookshelf/discussions/3744). The plugin system is experimental: plugins written for plugin API version 1 keep working while the server supports that version, but everything else can change.

> **Security:** plugins run inside the server process with full access to the database, the file system and the network. A broken plugin can stop the server. Only install plugins, and only add plugin repositories, that you trust.
>
> Users with upload permission can write files in library folders. The server refuses uploads whose real destination, after following symlinks, is inside a plugins folder, even when plugins are off. It also loads no plugins when a plugins folder is inside a library folder or contains one. Keep the metadata folder outside your library folders.

- [Enabling plugins](#enabling-plugins)
- [Managing plugins](#managing-plugins)
- [Plugin repositories](#plugin-repositories)
- [Writing a plugin](#writing-a-plugin)
- [HTTP API](#http-api)
- [Not done yet](#not-done-yet)

## Enabling plugins

Plugins are off by default. To turn them on, set the environment variable `ALLOW_PLUGINS=1`. In development, add `AllowPlugins: true` to the config exported by `dev.js`.

When plugins are on, admins see a **Plugins** page in the settings of the web client. The web client screens are a separate change in [audiobookshelf-client-react](https://github.com/audiobookshelf/audiobookshelf-client-react). Without them, plugins are managed with the [HTTP API](#http-api).

| Environment variable | Description                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------------- |
| `ALLOW_PLUGINS`      | `1` turns plugins on                                                                                            |
| `DEV_PLUGINS_PATH`   | A second plugins folder, for plugin development. See [Development plugins folder](#development-plugins-folder). |

## Managing plugins

The Plugins page has three tabs:

- **Installed**: every plugin folder the server found, with its status.
- **Available**: plugins in the plugin repositories you added, to install or update.
- **Repositories**: the plugin repositories.

Admins can see all of it and change plugin settings. Only the root user can install, update, enable, disable, reload and uninstall plugins, and add or remove repositories. None of it needs a server restart.

| Status         | Meaning                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------- |
| Running        | The plugin's `init` finished, and its extensions, event handlers, jobs, routes and metadata providers are active |
| Starting       | `init` is running                                                                                                |
| Disabled       | Stopped by the root user. It stays stopped after a restart.                                                      |
| Needs approval | Plugin files the root user has not approved yet. The plugin's code has not run.                                  |
| Failed         | The plugin could not be read or started: invalid manifest, missing `index.js`, `init` threw or took too long, …  |

### Approval

The server never runs plugin code that the root user has not approved. When a plugin is enabled, the server stores a sha256 hash of all its files (`.git` folders are skipped; at most 20,000 files and 512 MB). Every time the plugin starts or is reloaded, the server hashes the files again. If they changed, for example because someone copied a different version into the plugins folder, the plugin does not start and shows **Needs approval** until the root user approves the new files.

The approve button sends the hash that the page showed. If the files changed after the page loaded, the server refuses, so the files that get approved are the ones that were checked.

Plugins installed from a repository by the root user are approved when they are installed. Plugins in the development plugins folder need no approval.

### Installing a plugin by hand

1. Put the plugin folder in `{metadata}/plugins/`, for example `/metadata/plugins/example-plugin/`. The folder name does not matter: plugins are identified by the `id` in their manifest.
2. As the root user, click **Reload All** on the Plugins page, or restart the server.
3. Check the plugin's files, then click **Approve & Enable**.

### Reloading, disabling and uninstalling

- **Reload** stops a plugin, reads its files again and starts it. Use it after changing a plugin's files.
- **Reload All** does the same for every plugin, and finds plugin folders that were added or removed.
- **Disable** stops a plugin. It stays stopped until it is enabled again, also when it is updated.
- **Uninstall** stops a plugin and deletes its folder. Its settings and stored data are kept, so installing it again brings them back, unless you choose to delete them too.

### Backups and authentication settings

While plugins are on, only the root user can create, download, restore or upload backups, change the backup folder, or change the authentication settings. Each of these could let an admin log in as the root user, who decides what code runs on the server:

- A backup holds the secret the server signs logins with, and everyone's sessions.
- Restoring a backup replaces every user, the root user included, and a backup is a database file that anyone can edit.
- The authentication settings decide who can log in, with which OpenID Connect provider, and how its accounts are matched to users.

Admins can still see the list of backups and delete backups.

For the same reason, while plugins are on:

- Only the root user can change which other sites can use the server's API (`allowedOrigins`) and whether other sites can show Audiobookshelf in a frame (`allowIframe`).
- Files in a library that browsers could show as a web page, like HTML and SVG files, are always downloaded. Users who can upload could otherwise send the root user a link to a page that acts as them.

None of this applies while plugins are off, so an admin could have used it before you turned plugins on. If your server has admins you do not fully trust, check the users and the authentication settings first.

A restore keeps which plugins are approved and enabled, where they were installed from, and the list of plugin repositories, as they were before the restore. Plugin settings and stored data come from the backup. A plugin that was installed after the backup was made keeps running, but starts with its default settings and no stored data. A plugin that was not in the database before the restore needs approval again. All plugins are stopped during the restore and started again after it, also when it fails.

### Development plugins folder

Set `DEV_PLUGINS_PATH` to a folder to load plugins from it too. Plugins in it run without approval, so you can change their code and click **Reload**. They cannot be uninstalled from the web client. Use it only on development servers: anyone who can write to that folder can run code on the server.

## Plugin repositories

A plugin repository is a JSON file, the repository index, that lists plugins and where to download them. It can be hosted anywhere that serves files over https, such as GitHub Pages.

To use one, the root user adds the URL of its index on the **Repositories** tab. Its plugins then show on the **Available** tab, with their versions and changelogs. **Install** downloads the chosen version, checks it and starts it:

1. The zip is downloaded, and its sha256 must match the one in the index.
2. Its `manifest.json` must have the `id` and `version` that the index lists.
3. The plugin folder is replaced, the files are approved and the plugin starts. If an update fails to start, the previous version is put back.

A plugin is updated only from the repository it was installed from, so another repository cannot replace it with a plugin that reuses its id. To switch repositories, uninstall the plugin first. A plugin that was copied into the plugins folder by hand can be replaced by installing it from a repository.

Indexes are cached for 15 minutes. **Refresh** on the Available tab downloads them again.

> Repositories served over http are marked on the Repositories tab: anyone on the network path can change the index, and with it the plugins you install. The sha256 in the index does not help when the index itself can be changed.

### Repository index

See [`repository.example.json`](repository.example.json).

```json
{
  "name": "My Plugins",
  "description": "Plugins by me",
  "plugins": [
    {
      "id": "4f0e7e0c-5b52-4c38-9a5f-2b8a1f0d6c11",
      "name": "Example Plugin",
      "owner": "you",
      "description": "What the plugin does",
      "repositoryUrl": "https://github.com/you/abs-example-plugin",
      "documentationUrl": "https://github.com/you/abs-example-plugin#readme",
      "releases": [
        {
          "version": "1.0.0",
          "apiVersion": 1,
          "requiredServerVersion": ">=3.0.0",
          "downloadUrl": "releases/example-plugin-1.0.0.zip",
          "sha256": "9f2c…",
          "changelog": "First release",
          "releasedAt": "2026-12-01"
        }
      ]
    }
  ]
}
```

| Key                                           | Required | Description                                                     |
| --------------------------------------------- | -------- | --------------------------------------------------------------- |
| `name`                                        | yes      | Name of the repository                                          |
| `description`                                 | no       |                                                                 |
| `plugins`                                     | yes      | Array of plugins                                                |
| `plugins[].id`                                | yes      | The `id` in the plugin's manifest                               |
| `plugins[].name`                              | yes      |                                                                 |
| `plugins[].owner`, `description`              | no       |                                                                 |
| `plugins[].repositoryUrl`, `documentationUrl` | no       | http(s) URLs, linked on the Available tab                       |
| `plugins[].releases`                          | yes      | Array of releases, in any order                                 |
| `releases[].version`                          | yes      | semver version. Must match the `version` in the zip's manifest. |
| `releases[].apiVersion`                       | no       | Plugin API version the release uses. Defaults to `0`.           |
| `releases[].requiredServerVersion`            | no       | semver range of the server versions the release works with      |
| `releases[].downloadUrl`                      | yes      | URL of the zip, absolute or relative to the index URL           |
| `releases[].sha256`                           | yes      | sha256 of the zip, in hex, for example from `sha256sum`         |
| `releases[].changelog`                        | no       | Shown under the version                                         |
| `releases[].releasedAt`                       | no       | Date, for example `2026-12-01`                                  |

Entries that are not valid are skipped and listed on the Repositories tab. Releases that need another server version or plugin API version are listed, with the reason, but cannot be installed.

The zip holds the plugin folder's files, with `manifest.json` and `index.js` either at the root of the zip or in a single folder at the root, as in the zips GitHub makes of a repository.

| Limit                      |                   |
| -------------------------- | ----------------- |
| Repositories               | 50                |
| Index download             | 5 MB, 15 seconds  |
| Plugins in an index        | 1,000             |
| Releases per plugin        | 100               |
| Zip download               | 100 MB, 5 minutes |
| Files in a zip             | 10,000            |
| Size of the files in a zip | 300 MB            |

Downloads follow up to 5 redirects. An https index is refused when any of its redirects goes to http. Zips can be served over http, because the sha256 from the index protects them. Zip entries with `..` or absolute paths, or that unpack to another size than the zip says, are refused, and symlinks in a zip are not created.

## Writing a plugin

See [`example-plugin`](example-plugin) for a working plugin that uses most of the plugin API, and [`example-metadata-provider`](example-metadata-provider) for a metadata provider.

```
example-plugin/
├── manifest.json   required, describes the plugin
├── index.js        required, the plugin code (CommonJS)
└── ...             any other files the plugin needs
```

### manifest.json

```json
{
  "id": "4f0e7e0c-5b52-4c38-9a5f-2b8a1f0d6c11",
  "name": "Example Plugin",
  "version": "1.0.0",
  "apiVersion": 1,
  "owner": "you",
  "description": "What the plugin does",
  "repositoryUrl": "https://github.com/you/abs-example-plugin",
  "documentationUrl": "https://github.com/you/abs-example-plugin#readme",
  "requiredServerVersion": ">=3.0.0",
  "config": {
    "description": "Shown above the settings form",
    "formFields": []
  },
  "extensions": []
}
```

| Key                     | Required | Description                                                                                                                    |
| ----------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `id`                    | yes      | A UUID that identifies the plugin. Generate it once and never change it.                                                       |
| `name`                  | yes      | Display name                                                                                                                   |
| `version`               | yes      | [semver](https://semver.org) version, e.g. `1.0.0`                                                                             |
| `apiVersion`            | no       | `1` for the [plugin API](#plugin-api-version-1). Without it, the plugin gets [server internals](#api-version-0) (version `0`). |
| `owner`                 | no       | Who made the plugin                                                                                                            |
| `description`           | no       |                                                                                                                                |
| `repositoryUrl`         | no       | http(s) URL, linked from the plugin settings page                                                                              |
| `documentationUrl`      | no       | http(s) URL, linked from the plugin settings page                                                                              |
| `requiredServerVersion` | no       | semver range. The plugin does not start on other server versions.                                                              |
| `config`                | no       | Settings form shown to admins on the plugin settings page: `description` and `formFields`                                      |
| `userConfig`            | no       | Settings form each user fills in for themselves, see [Settings for each user](#settings-for-each-user)                         |
| `extensions`            | no       | UI extension points, see [Extensions](#extensions)                                                                             |
| `jobs`                  | no       | Scheduled jobs, see [Scheduled jobs](#scheduled-jobs)                                                                          |
| `routes`                | no       | API routes, see [API routes](#api-routes)                                                                                      |
| `metadataProviders`     | no       | Metadata providers for Match and cover search, see [Metadata providers](#metadata-providers)                                   |
| `localization`          | no       | Translations, see [Translations](#translations)                                                                                |

`userConfig`, `jobs`, `routes`, `metadataProviders`, and the extension targets other than `item.detail.actions`, need `"apiVersion": 1`. Unknown keys are ignored. A manifest that fails validation is reported on the Plugins page.

### Form fields

Used by `config.formFields`, `userConfig.formFields` and extension prompts (`prompt.formFields`).

```json
{
  "name": "webhookUrl",
  "type": "text",
  "label": "Webhook URL",
  "description": "Help text shown under the field",
  "placeholder": "https://example.com",
  "required": false,
  "default": ""
}
```

| Key           | Required | Description                                                                                                                                         |
| ------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | yes      | Key of the value: a letter, then up to 63 letters, numbers, `_` and `-`. Not for sections.                                                          |
| `type`        | yes      | See the types below                                                                                                                                 |
| `label`       | yes      |                                                                                                                                                     |
| `description` | no       |                                                                                                                                                     |
| `placeholder` | no       |                                                                                                                                                     |
| `required`    | no       | Defaults to `false`. A required checkbox must be checked, and a required list must have a value.                                                    |
| `default`     | no       | Must be a valid value for the field. A list for fields with `multiple` and for `tags`. Not allowed for `library` and `user` fields.                 |
| `options`     | select   | Array of `{ "value": "...", "label": "..." }`, or strings used as value and label                                                                   |
| `multiple`    | no       | `select`, `library` and `user` only. `true` to pick several values: the value is a list.                                                            |
| `maxItems`    | no       | Lists only. Most values in the list, up to 1000. Defaults to 100.                                                                                   |
| `maxLength`   | no       | `text`, `textarea` and `password` only. Longest value accepted, up to 100000. Defaults to 10000.                                                    |
| `minLength`   | no       | `text`, `textarea` and `password` only. Shortest value accepted. An empty optional field is still accepted.                                         |
| `pattern`     | no       | `text`, `textarea` and `password` only. A JavaScript regular expression (with the `u` flag) that the whole value must match, e.g. `"https?://.+"`.  |
| `min`, `max`  | no       | `number` only                                                                                                                                       |
| `showIf`      | no       | `{ "field": "name", "equals": value or [values] }`: show the field only when an earlier field has one of the values. See [Conditions](#conditions). |

| Type       | Value                                                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------------------------------------- |
| `text`     | string                                                                                                                      |
| `textarea` | string                                                                                                                      |
| `password` | string, see below                                                                                                           |
| `number`   | number or `null`                                                                                                            |
| `checkbox` | boolean                                                                                                                     |
| `select`   | one of the option values or `null`, or a list of them with `multiple`                                                       |
| `library`  | a library id or `null`, or a list with `multiple`. Users can only pick libraries they can access.                           |
| `user`     | a user id or `null`, or a list with `multiple`. Only in `config`, the settings for admins.                                  |
| `tags`     | a list of strings, at most 200 characters each. Users type them in.                                                         |
| `section`  | no value: a heading with `label` and `description` that groups the fields after it. A section can have `showIf`. No `name`. |

Saved `password` settings are never sent back to the browser. The settings form shows that a password is saved: leave the field empty to keep it, type a new one to replace it, or clear it. The plugin gets the value from `getConfig()`. Passwords are stored as plain text in the database.

The server validates submitted values against the form fields before calling the plugin: unknown keys are dropped, numbers are converted, values that break a rule are rejected, and empty optional values become `""` (text types), `null` (number, select, library and user), `[]` (lists) or `false` (checkbox). Ids of libraries and users that do not exist are dropped, and so are libraries the user cannot access. The web client checks the same rules before it sends the form.

Default settings are saved when the plugin is first installed or enabled, and defaults for fields added in a new plugin version are filled in when it starts.

#### Conditions

`showIf` shows a field only when an earlier field in the same form has one of the values in `equals`. For a list field, one of the values must be in the list. Password fields cannot be used in conditions. A field that depends on a hidden field is hidden too, and a section with `showIf` hides all fields up to the next section.

```json
[
  { "name": "notifyOnFinished", "type": "checkbox", "label": "Notify when a user finishes an item" },
  { "name": "libraries", "type": "library", "multiple": true, "label": "Only in these libraries", "showIf": { "field": "notifyOnFinished", "equals": true } }
]
```

Hidden fields are not required. Their saved values are kept if they are valid, so they come back when the field is shown again, and cleared otherwise. Check the condition yourself before you use the value of a field that can be hidden.

### Extensions

Extensions add actions and panels to the web client.

```json
{
  "name": "reportItem",
  "target": "item.detail.actions",
  "label": "Report an issue",
  "prompt": {
    "message": "What is wrong with this item?",
    "formFields": []
  },
  "restrictToAccountTypes": ["admin", "root"]
}
```

| Key                      | Required | Description                                                                                                                                           |
| ------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                   | yes      | Passed to `onAction` as `actionName`. Unique within the plugin.                                                                                       |
| `target`                 | yes      | Where the extension is shown, see below                                                                                                               |
| `label`                  | yes      | Text in the UI                                                                                                                                        |
| `prompt`                 | no       | Show a modal before running the action, with a `message` to confirm and/or `formFields` to fill in. Not for panels.                                   |
| `restrictToAccountTypes` | no       | Only these account types see and can run the action: `root`, `admin`, `user`, `guest`. Default: everyone. `admin` does not include `root`: list both. |

Targets:

| Target                    | Where                                                 | Context                                                                                                     |
| ------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `item.detail.actions`     | The "more" menu on the item page                      | `context.libraryItem`                                                                                       |
| `item.card.actions`       | The "more" menu on book and podcast cards             | `context.libraryItem`                                                                                       |
| `item.detail.panel`       | A panel on the item page, filled by `onPanel`         | `context.libraryItem`                                                                                       |
| `episode.actions`         | A menu on each episode on a podcast's page            | `context.libraryItem` (the podcast) and `context.episode`                                                   |
| `library.toolbar.actions` | The menu in the toolbar of the library and home pages | `context.library`                                                                                           |
| `series.actions`          | The menu in the toolbar of a series page              | `context.series`, and `context.libraryItemIds`: the ids of the books in the series that the user can access |
| `author.actions`          | A menu next to the name on an author page             | `context.author`                                                                                            |

Users can only run actions on, and see panels for, things they can access: the server checks before it calls the plugin. The context values are plain JSON as the API returns them.

When a user clicks an extension, the client shows the prompt (if there is one), then sends the action to the server, which calls the plugin's `onAction`. The message or error the plugin returns is shown to the user. Extensions appear and disappear in open browser tabs as plugins start and stop.

#### Panels

The item page loads each `item.detail.panel` extension from the plugin's `onPanel` hook. Return `null` to show nothing, or:

```js
{
  title: 'Ratings', // optional, defaults to the extension label
  text: 'Plain text. Line breaks are kept.',
  rows: [{ label: 'Average', value: 4.5 }], // value: string, number, boolean or null
  links: [{ label: 'Open on example.com', url: 'https://example.com/book/1' }]
}
```

Panels are plain text: nothing is shown as HTML. `title` can be up to 200 characters, `text` up to 10000. Up to 100 rows (labels up to 200 characters, values up to 2000) and 20 links, which must be http(s) URLs and open in a new tab. A panel that breaks these limits is not shown, and the error is logged.

### Scheduled jobs

```json
"jobs": [
  {
    "name": "reportSummary",
    "label": "Send report summary",
    "description": "Shown on the plugin settings page",
    "schedule": "0 8 * * *"
  }
]
```

`schedule` is a cron expression with 5 fields (minute, hour, day of month, month, day of week), in the server's time zone. The server calls `onJob(context, jobName)` on the schedule while the plugin runs. If the job is still running when it is due again, that run is skipped. A plugin can have up to 20 jobs.

The plugin settings page lists the jobs with their schedule, next run and last run, and admins can run a job at once with "Run now". Return `{ message }` or `{ error }`: it is shown as the result of the last run. A job can run for up to an hour; then `context.signal` aborts and the run is marked as failed. A job that ignores the signal goes on, and it does not start again until it is done, so two runs never do the same work at once.

### API routes

Plugins can answer HTTP requests under `/api/plugins/{plugin id}/routes/...`, for other apps and scripts.

```json
"routes": [
  { "method": "GET", "path": "/reports", "access": "admin" },
  { "method": "DELETE", "path": "/reports/:libraryItemId", "access": "admin" }
]
```

| Key      | Required | Description                                                                                                      |
| -------- | -------- | ---------------------------------------------------------------------------------------------------------------- |
| `method` | yes      | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`                                                                        |
| `path`   | yes      | `/`, or segments that each start with `/`: letters, numbers, `-`, `_`, `.` and `~`, or a `:name` parameter.      |
| `access` | no       | Who can call the route: `user` (every signed-in user), `admin` (admins and root) or `root`. Defaults to `admin`. |

Requests need a signed-in user or an API key (Settings > API Keys), like the rest of the API. Routes are matched in the order of the manifest, so put `/items/export` before `/items/:id`: a route that an earlier one hides is refused. A plugin can have up to 50. A route with `"access": "user"` has to check [what the user can see](#what-users-can-see-and-do) itself.

The server calls `onRequest(context, request)`, with `context.user` set to the user who sent the request. `request` is `{ method, path, route, params, query, body, headers }`: `route` is the matched `path` from the manifest, `params` the values of its `:name` parameters, and `body` the parsed JSON or form body (`{}` when the request has none). The caller's credentials are left out: the `Authorization`, `Cookie`, `X-Refresh-Token` and `Proxy-Authorization` headers, and the `token` query parameter.

Return `{ status, body }`. `body` is sent as JSON. `status` defaults to `200` and must be 200 to 299 or 400 to 599: plugins cannot set headers, so they cannot redirect. Return nothing for `204 No Content`. If `onRequest` throws or returns something else, the response is `500`; if it takes longer than 30 seconds, `504`.

### Metadata providers

```json
"metadataProviders": [{ "name": "bookCatalog", "label": "My Book Catalog" }]
```

Providers are for books: podcasts are not supported yet. While the plugin runs, each provider is listed in Match, in cover search and in the library settings for books, like a custom metadata provider. Searches call `onMetadataSearch(context, providerName, query)`, with `query` `{ title, author, isbn, asin, mediaType }` (`author`, `isbn` and `asin` can be `null`). Return a list of matches in the format of [custom metadata providers](https://github.com/advplyr/audiobookshelf/blob/master/custom-metadata-provider-specification.yaml): `title`, `subtitle`, `author`, `narrator`, `publisher`, `publishedYear`, `description`, `cover`, `isbn`, `asin`, `genres`, `tags`, `series` (`[{ series, sequence }]`), `language` and `duration`. Up to 50 matches are used. Descriptions are cleaned of unsafe HTML.

A search that throws, or that takes longer than the provider timeout of the server, returns no matches, and the error is logged. A library that uses a plugin provider keeps it as its setting while the plugin is stopped, and matches with it return nothing until the plugin runs again.

### Settings for each user

`userConfig` is a settings form that each user fills in for themselves on their account page. It takes the same form fields as `config`, except `user` fields.

```json
"userConfig": {
  "description": "Shown above the form",
  "formFields": [{ "name": "shareFinished", "type": "checkbox", "label": "Tell the webhook when I finish an item", "default": true }]
}
```

In hooks run for a user (`onAction`, `onPanel`, `onRequest` and `onUserConfigSave`), `context.userConfig` holds that user's settings, with defaults for fields they never saved, and `context.userStorage` is storage for that user. Anywhere else, use `context.users.getConfig(userId)`, `context.users.listWithConfig()` and `context.users.storage(userId)`.

When a user saves their settings while the plugin runs, the server calls `onUserConfigSave(context, values)` first, with `context.userConfig` still holding the previous settings. Return `{ error }` to reject them. User settings and storage are deleted with the user, and with the plugin's data when it is uninstalled with "Also delete its settings and saved data".

### Translations

Every text in the manifest can have a translation key next to it: `labelKey` for `label`, `descriptionKey` for `description`, `placeholderKey` for `placeholder` and `messageKey` for a prompt's `message`. Add the translations to `localization` at the root of the manifest:

```json
{
  "description": "Lets users report problems",
  "descriptionKey": "PluginDescription",
  "extensions": [{ "name": "reportItem", "target": "item.detail.actions", "label": "Report an issue", "labelKey": "ActionReport" }],
  "localization": {
    "de": { "PluginDescription": "Benutzer können Probleme melden", "ActionReport": "Problem melden" },
    "pt-br": { "ActionReport": "Relatar um problema" }
  }
}
```

Everyone who can use some part of the plugin gets all its translations for their language, also the ones for admin settings and pages. Do not put anything private in them.

The web client shows the text in the language the user chose. For a language with a region, such as `de-at`, it falls back to the language without region (`de`), then to the text in the manifest. Language codes are those of the web client, in lower case. Keys start with a letter and contain letters, numbers, `.`, `_` and `-`. `localization` can be at most 256 KB of JSON. Metadata provider labels, plugin names, and text that hooks return are not translated.

### index.js

```js
// Required: called when the plugin starts
module.exports.init = async (context) => {}

// Optional: called when the plugin stops
module.exports.shutdown = async (context) => {}

// Required if the manifest has extensions with actions: called when a user runs an extension
module.exports.onAction = async (context, actionName, target, data) => {
  return { message: 'Done' } // or { error: 'Something went wrong' }
}

// Optional: called when an admin saves the plugin settings, before they are stored
module.exports.onConfigSave = async (context, config) => {
  // return { error: '...' } to reject the settings
}
```

| Hook               | Arguments                           | Called                                                                                                        | Time limit                                    |
| ------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `init`             | `context`                           | When the plugin starts: at server start, and when it is enabled, reloaded or updated                          | 30 seconds, or the plugin is marked as failed |
| `shutdown`         | `context`                           | When the plugin stops: when it is disabled, reloaded, updated or uninstalled, and when the server stops       | 10 seconds, then the plugin is stopped anyway |
| `onAction`         | `context, actionName, target, data` | When a user runs an extension. `data` holds the validated prompt values.                                      | 30 seconds, then the user gets an error       |
| `onConfigSave`     | `context, config`                   | When an admin saves the settings while the plugin runs. `config` holds the validated settings, not yet saved. | 30 seconds, then the settings are not saved   |
| `onPanel`          | `context, extensionName, target`    | When the item page shows a panel extension                                                                    | 30 seconds, then no panel is shown            |
| `onJob`            | `context, jobName`                  | On the schedule of a job, or when an admin runs it                                                            | 1 hour, then the run is marked as failed      |
| `onRequest`        | `context, request`                  | For requests to the plugin's API routes                                                                       | 30 seconds, then the response is `504`        |
| `onMetadataSearch` | `context, providerName, query`      | When a user searches with one of the plugin's metadata providers                                              | The server's metadata provider timeout        |
| `onUserConfigSave` | `context, values`                   | When a user saves their settings while the plugin runs                                                        | 30 seconds, then the settings are not saved   |

A plugin must export the hooks its manifest needs: `onAction` for action extensions, `onPanel` for panels, `onJob` for jobs, `onRequest` for routes and `onMetadataSearch` for metadata providers. Otherwise it fails to start.

`onAction`, `onConfigSave`, `onJob` and `onUserConfigSave` return `{ message }` to show a message, or `{ error }` to fail. Saved settings keys that are not form fields are kept.

When a hook times out or the plugin stops, `context.signal` aborts. Pass it to `fetch` and other calls that take an `AbortSignal`, so they stop too. The plugin's own code keeps running after a time limit: the server only stops waiting for it.

When a plugin stops, its event handlers and scheduled jobs are removed for you. Stop your own timers and close connections in `shutdown`, or they keep running in the server after the plugin was disabled or updated. That also goes for hooks it added to the models in `internals.Database`, listeners on `internals.SocketAuthority` and servers it started. So for these plugins **Disable** and **Uninstall** only stop what `shutdown` stops; restart the server to be sure. What such leftover code stores with `context.storage` or `userStorage` is not saved, and the server logs a warning, so an old version cannot replace what the new one stored.

An `init` that fails or takes too long is not undone either: `shutdown` is not called, and timers and hooks that `init` already set up keep running. Do what can fail first, and set up timers last.

If a hook or an event handler throws, the error is logged and the server keeps running. Errors from code that runs outside hooks and event handlers, such as a timer or a promise you do not await, are not caught for you. Catch them yourself: **an unhandled promise rejection stops the server.**

### Plugin API (version 1)

Plugins with `"apiVersion": 1` in their manifest get this `context` in every hook. It only changes with a new API version, except `internals`. Functions that read or write the database return promises.

| Property                                                                  | Description                                                                                                                                                                                                   |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiVersion`                                                              | `1`                                                                                                                                                                                                           |
| `plugin`                                                                  | `{ id, name, version, path, isDev }`                                                                                                                                                                          |
| `log.debug()`, `info()`, `warn()`, `error()`                              | Write to the server log, prefixed with the plugin name                                                                                                                                                        |
| `events.on(name, handler)`                                                | Run `handler(payload)` after a [server event](#server-events). Returns a function that removes the handler. Can only be called while the plugin starts or runs.                                               |
| `events.names`                                                            | The names of all server events                                                                                                                                                                                |
| `storage.get(key)`                                                        | A copy of the stored value, or `undefined`                                                                                                                                                                    |
| `storage.set(key, value)`                                                 | Store a JSON value (string, number, boolean, null, array or object). Returns a promise. `undefined` deletes the key.                                                                                          |
| `storage.update(key, fn)`                                                 | Store what `fn(value)` returns, where `value` is the stored value, with no other write in between. `fn` cannot be async. Use it when the new value depends on the old one.                                    |
| `storage.delete(key)`, `storage.getAll()`                                 | Delete a key; get a copy of all stored values                                                                                                                                                                 |
| `getConfig()`                                                             | A copy of the saved settings, passwords included                                                                                                                                                              |
| `libraryItems.get(id)`, `libraryItems.get(id, { userId })`                | The library item as the API returns it, or `null`. With `userId`, `null` too for an item that user cannot access: see [what users can see](#what-users-can-see-and-do).                                       |
| `users.get(id)`                                                           | `{ id, username, type, isActive }`, or `null`                                                                                                                                                                 |
| `users.getConfig(userId)`                                                 | The user's [settings](#settings-for-each-user) for the plugin, with defaults, or `null` for an unknown user                                                                                                   |
| `users.listWithConfig()`                                                  | `[{ user: { id, username, type }, config }]` for the active users who saved settings for the plugin                                                                                                           |
| `users.storage(userId)`                                                   | Storage for the user, with the same functions as `storage`. Throws for an unknown user.                                                                                                                       |
| `signal`                                                                  | In hooks: an `AbortSignal` that aborts when the hook times out or the plugin stops                                                                                                                            |
| `user`                                                                    | In `onAction`, `onPanel`, `onRequest` and `onUserConfigSave`: `{ id, username, type, permissions }` of the user. `permissions` is `{ update, delete, download, upload }`, what the user can do on the server. |
| `userConfig`, `userStorage`                                               | With `user`: that user's settings for the plugin and their storage                                                                                                                                            |
| `libraryItem`, `episode`, `library`, `series`, `libraryItemIds`, `author` | In `onAction` and `onPanel`: what the extension is used on, see the [targets](#extensions)                                                                                                                    |
| `internals`                                                               | `{ Logger, Database, SocketAuthority, TaskManager, ShareManager, RssFeedManager, PodcastManager }`. Server internals: **not** stable, they can change in any release.                                         |

Storage is kept in the database with the plugin's settings, and survives updates and reinstalls. Keys are strings of 1 to 200 characters, and all stored values together can be at most 1,048,576 characters of JSON, for the plugin and for each user. Writes are saved one after another, in the order they were made. Until a write is saved, `get` returns the old value, and hooks and event handlers run at the same time. So `set('list', [...get('list'), item])` can lose items when two handlers do it at once: use `update('list', (list = []) => [...list, item])`.

#### What users can see and do

The server checks who can use an extension or a route, and that the user can access the item that an extension is used on. It does not check what your plugin then does. Users can be limited to some libraries, to items with some tags, and to items that are not explicit, and `libraryItems.get(id)` finds every item. So in hooks that run for a user:

- Get items with `libraryItems.get(id, { userId: context.user.id })` when the id comes from the user or you show the item to them, for example in a route with `"access": "user"`. Such a route is open to every account, guests included.
- Check `context.user.permissions` before you change, delete or send a file for them. Without the check, a user who cannot edit items could do it through your plugin.

#### Server events

Event handlers run after the change has been saved, never during the request that made it, so a slow handler does not slow down the server. Each plugin gets its own copy of the payload. Handlers can be async.

| Event                       | When                                                                     | Payload                                                                                                                                                                                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `libraryItem.added`         | A library item was added, for example by a scan or as a new podcast      | `{ libraryItem }`, as from `libraryItems.get`                                                                                                                                                                                                                                         |
| `libraryItem.updated`       | A library item changed: metadata edits, matches, scans, new episodes, …  | `{ libraryItem }`                                                                                                                                                                                                                                                                     |
| `libraryItem.removed`       | A library item was deleted                                               | `{ libraryItem: { id, libraryId } }`                                                                                                                                                                                                                                                  |
| `podcastEpisode.downloaded` | A podcast episode finished downloading                                   | `{ podcastEpisode, isAutoDownload }`. `podcastEpisode.libraryItem` is the podcast.                                                                                                                                                                                                    |
| `library.scanFinished`      | A library scan ended                                                     | `{ libraryId, libraryName, status, results }`. `status` is `completed`, `canceled` or `failed`. `results` is `{ added, updated, missing, elapsed, text }`.                                                                                                                            |
| `mediaProgress.updated`     | Listening or reading progress was saved. Often, during playback.         | `{ mediaProgress }`: `id, userId, libraryItemId, episodeId, mediaItemId, mediaItemType, duration, progress, currentTime, isFinished, hideFromContinueListening, ebookLocation, ebookProgress, lastUpdate, startedAt, finishedAt`                                                      |
| `mediaProgress.finished`    | A book or episode was marked as finished                                 | `{ mediaProgress }`                                                                                                                                                                                                                                                                   |
| `playbackSession.started`   | A user started playing                                                   | `{ playbackSession }`: `id, userId, libraryId, libraryItemId, bookId, episodeId, mediaType, displayTitle, displayAuthor, duration, playMethod, mediaPlayer, timeListening, startTime, currentTime, startedAt, updatedAt`. Device details, which include the IP address, are left out. |
| `playbackSession.closed`    | A playback session was closed by the player, or after it stopped syncing | `{ playbackSession }`                                                                                                                                                                                                                                                                 |
| `user.login`                | A user logged in with a password or OpenID Connect                       | `{ user: { id, username, type } }`                                                                                                                                                                                                                                                    |

```js
module.exports.init = async (context) => {
  context.events.on('mediaProgress.finished', async ({ mediaProgress }) => {
    const libraryItem = await context.libraryItems.get(mediaProgress.libraryItemId)
    context.log.info(`Finished "${libraryItem?.media.metadata.title}"`)
  })
}
```

### API version 0

Plugins without `apiVersion`, like the ones written for the first proposal in discussion #3744, get server internals instead of the plugin API. They keep working, but they use parts of the server that can change in any release, so new plugins should use version 1. Version 0 plugins can only use `config`, and extensions with the `item.detail.actions` target.

| Property          | Description                                                                                                                                                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Logger`          | Server logger (`Logger.info`, `Logger.warn`, `Logger.error`, `Logger.debug`)                                                                                                                                                                                                               |
| `Database`        | Server database, e.g. `Database.libraryItemModel`, `Database.mediaProgressModel` (Sequelize models)                                                                                                                                                                                        |
| `SocketAuthority` | Emit socket events to clients                                                                                                                                                                                                                                                              |
| `TaskManager`     | Show tasks in the web client                                                                                                                                                                                                                                                               |
| `ShareManager`    | Media item shares                                                                                                                                                                                                                                                                          |
| `RssFeedManager`  | RSS feeds                                                                                                                                                                                                                                                                                  |
| `PodcastManager`  | Podcast episode downloads                                                                                                                                                                                                                                                                  |
| `pluginInstance`  | The plugin's Sequelize record. `pluginInstance.config` holds the settings. `pluginInstance.extraData` is free storage for the plugin: set it to a **new** object and call `pluginInstance.save()`. A change inside the object it already has, like `extraData.list.push(1)`, is not saved. |
| `manifest`        | The validated manifest                                                                                                                                                                                                                                                                     |
| `pluginPath`      | Absolute path of the plugin folder                                                                                                                                                                                                                                                         |
| `user`            | `onAction` only: the user who ran the action (Sequelize record)                                                                                                                                                                                                                            |
| `libraryItem`     | `onAction` only, for `item.*` targets: the library item (Sequelize record)                                                                                                                                                                                                                 |

Sequelize hooks that a version 0 plugin adds in `init`, for example on `Database.mediaProgressModel`, are not removed when the plugin stops. Remove them in `shutdown`, or use version 1 and server events.

## HTTP API

All routes return `404` when plugins are off.

| Route                                               | Access    | Description                                                                                                                                                                                                                         |
| --------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/plugins`                                  | admin     | Every plugin folder found, with status, errors, manifest and settings. Passwords are left out: `secretsSet` lists the password fields that have a value. Also `pluginsPath`, `devPluginsPath`, `loadError` and the server `events`. |
| `GET /api/plugins/:id`                              | admin     | One plugin, with its `jobs` (schedule, `isRunning`, `lastRun`) and its `metadataProviders`                                                                                                                                          |
| `POST /api/plugins/:id/config`                      | admin     | Body `{ "config": { ... } }`. Validates the settings, calls `onConfigSave` if the plugin runs, and saves them. An empty password keeps the saved one, `null` removes it.                                                            |
| `POST /api/plugins/:id/enable`                      | root      | Body `{ "hash": "..." }`, the `hash` from `GET /api/plugins`, needed when the plugin needs approval. Approves and starts the plugin. `409` if the files changed.                                                                    |
| `POST /api/plugins/:id/disable`                     | root      | Stops the plugin until it is enabled again                                                                                                                                                                                          |
| `POST /api/plugins/:id/reload`                      | root      | Stops the plugin, reads its files again, and starts it if it is enabled and approved                                                                                                                                                |
| `DELETE /api/plugins/:id?deleteData=1`              | root      | Stops the plugin and deletes its folder. With `deleteData=1`, also its settings and storage, and those of every user.                                                                                                               |
| `POST /api/plugins/reload`                          | root      | Stops all plugins, reads the plugins folders again and starts the enabled ones                                                                                                                                                      |
| `POST /api/plugins/:id/jobs/:jobName/run`           | admin     | Runs a job now. `202` with `{ job }`. `409` if the job is already running or the plugin does not run.                                                                                                                               |
| `POST /api/plugins/:id/action`                      | users     | Body `{ "extension": "name", "entityId": "...", "data": { ... } }`. `entityId` is the id of the library item, episode, library, series or author, depending on the target. Runs `onAction`.                                         |
| `GET /api/plugins/:id/panels/:extension?entityId=…` | users     | Runs `onPanel` for a panel extension and returns `{ panel }`. `panel` is `null` when there is nothing to show.                                                                                                                      |
| `GET /api/plugins/extensions?lang=de`               | users     | The extensions the user can use, grouped by plugin. With `lang`, `strings` holds each plugin's translations for that language.                                                                                                      |
| `GET /api/plugins/user-settings`                    | users     | The running plugins with `userConfig`, with the user's settings. Passwords are left out.                                                                                                                                            |
| `POST /api/plugins/:id/user-config`                 | users     | Body `{ "config": { ... } }`. Validates the user's settings, calls `onUserConfigSave`, and saves them.                                                                                                                              |
| `/api/plugins/:id/routes/...`                       | the route | The plugin's [API routes](#api-routes)                                                                                                                                                                                              |
| `GET /api/plugins/repositories`                     | admin     | The plugin repositories                                                                                                                                                                                                             |
| `POST /api/plugins/repositories`                    | root      | Body `{ "url": "..." }`. Downloads the index and adds the repository if the index is valid.                                                                                                                                         |
| `DELETE /api/plugins/repositories/:id`              | root      | Removes a repository. Its plugins stay installed.                                                                                                                                                                                   |
| `GET /api/plugins/catalog?refresh=1`                | admin     | The plugins in all repositories, with what can be installed. `refresh=1` downloads the indexes again.                                                                                                                               |
| `POST /api/plugins/install`                         | root      | Body `{ "repositoryId": "...", "pluginId": "...", "version": "1.0.0" }`. Installs or updates a plugin. Without `version`, installs the newest version that works with this server.                                                  |

When plugins are enabled, the login and `POST /api/authorize` responses include `plugins`: each running plugin's `id`, `name`, `version`, `hasUserConfig` and the `extensions` the user can use. Plugin settings are never sent to non-admin users.

When plugins start, stop or change, the server sends the socket event `plugins_updated`, without data, to all clients. Clients then load `GET /api/plugins/extensions` again. When a job starts or finishes, admins get the socket event `plugin_job_updated` with `{ pluginId, job }`.

## Not done yet

- Running plugins outside the server process, and permissions declared in the manifest. Plugins can still do anything the server can, and an unhandled promise rejection in a plugin stops the server.
- Extensions in the mobile apps. The apps do not show plugin actions, panels or user settings yet.
- Plugin pages: plugins cannot add their own pages to the web client.
- Signed plugins. A repository's index and its zips usually come from the same place, so whoever controls a repository can serve any code.
