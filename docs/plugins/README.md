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

| Status         | Meaning                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| Running        | The plugin's `init` finished, and its extensions and event handlers are active                                  |
| Starting       | `init` is running                                                                                               |
| Disabled       | Stopped by the root user. It stays stopped after a restart.                                                     |
| Needs approval | Plugin files the root user has not approved yet. The plugin's code has not run.                                 |
| Failed         | The plugin could not be read or started: invalid manifest, missing `index.js`, `init` threw or took too long, … |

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

See [`example-plugin`](example-plugin) for a working plugin that uses most of the plugin API.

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
| `extensions`            | no       | UI extension points, see [Extensions](#extensions)                                                                             |

Unknown keys are ignored. A manifest that fails validation is reported on the Plugins page.

### Form fields

Used by `config.formFields` and by extension prompts (`prompt.formFields`).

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

| Key           | Required | Description                                                                                      |
| ------------- | -------- | ------------------------------------------------------------------------------------------------ |
| `name`        | yes      | Key of the value. Starts with a letter; letters, numbers, `_` and `-`.                           |
| `type`        | yes      | `text`, `textarea`, `password`, `number`, `checkbox` or `select`                                 |
| `label`       | yes      |                                                                                                  |
| `description` | no       |                                                                                                  |
| `placeholder` | no       |                                                                                                  |
| `required`    | no       | Defaults to `false`. A required checkbox must be checked.                                        |
| `default`     | no       | Must match the type (string, number, boolean, or a select option value)                          |
| `options`     | select   | Array of `{ "value": "...", "label": "..." }`, or strings used as value and label                |
| `maxLength`   | no       | `text`, `textarea` and `password` only. Longest value accepted, up to 100000. Defaults to 10000. |

Saved `password` settings are never sent back to the browser. The settings form shows that a password is saved: leave the field empty to keep it, type a new one to replace it, or clear it. The plugin gets the value from `getConfig()`. Passwords are stored as plain text in the database.

The server validates submitted values against the form fields before calling the plugin: unknown keys are dropped, numbers are converted, values longer than `maxLength` are rejected, and empty optional values become `""` (text types), `null` (number and select) or `false` (checkbox).

Default settings are saved when the plugin is first enabled, and defaults for fields added in a new plugin version are filled in when it starts.

### Extensions

Extensions add actions to the web client.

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
| `prompt`                 | no       | Show a modal before running the action, with a `message` to confirm and/or `formFields` to fill in                                                    |
| `restrictToAccountTypes` | no       | Only these account types see and can run the action: `root`, `admin`, `user`, `guest`. Default: everyone. `admin` does not include `root`: list both. |

Targets:

| Target                | Where                                    | Context                                                                                    |
| --------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| `item.detail.actions` | The "more" menu on the item details page | `context.libraryItem` is the item. Users can only run the action on items they can access. |

When a user clicks an extension, the client shows the prompt (if there is one), then sends the action to the server, which calls the plugin's `onAction`. The message or error the plugin returns is shown to the user. Extensions appear and disappear in open browser tabs as plugins start and stop.

### index.js

```js
// Required: called when the plugin starts
module.exports.init = async (context) => {}

// Optional: called when the plugin stops
module.exports.shutdown = async (context) => {}

// Required if the manifest has extensions: called when a user runs an extension
module.exports.onAction = async (context, actionName, target, data) => {
  return { message: 'Done' } // or { error: 'Something went wrong' }
}

// Optional: called when an admin saves the plugin settings, before they are stored
module.exports.onConfigSave = async (context, config) => {
  // return { error: '...' } to reject the settings
}
```

| Hook           | Arguments                           | Called                                                                                                        | Time limit                                    |
| -------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `init`         | `context`                           | When the plugin starts: at server start, and when it is enabled, reloaded or updated                          | 30 seconds, or the plugin is marked as failed |
| `shutdown`     | `context`                           | When the plugin stops: when it is disabled, reloaded, updated or uninstalled, and when the server stops       | 10 seconds, then the plugin is stopped anyway |
| `onAction`     | `context, actionName, target, data` | When a user runs an extension. `data` holds the validated prompt values.                                      | 30 seconds, then the user gets an error       |
| `onConfigSave` | `context, config`                   | When an admin saves the settings while the plugin runs. `config` holds the validated settings, not yet saved. | 30 seconds, then the settings are not saved   |

`onAction` and `onConfigSave` return `{ message }` to show a message, or `{ error }` to fail. Saved settings keys that are not form fields are kept.

When a plugin stops, its event handlers are removed for you. Stop your own timers and close connections in `shutdown`, or they keep running in the server after the plugin was disabled or updated. That also goes for hooks it added to the models in `internals.Database`, listeners on `internals.SocketAuthority` and servers it started. So for these plugins **Disable** and **Uninstall** only stop what `shutdown` stops; restart the server to be sure. What such leftover code stores with `context.storage` is not saved, and the server logs a warning, so an old version cannot replace what the new one stored.

An `init` that fails or takes too long is not undone either: `shutdown` is not called, and timers and hooks that `init` already set up keep running. Do what can fail first, and set up timers last.

If a hook or an event handler throws, the error is logged and the server keeps running. Errors from code that runs outside hooks and event handlers, such as a timer or a promise you do not await, are not caught for you. Catch them yourself: **an unhandled promise rejection stops the server.**

### Plugin API (version 1)

Plugins with `"apiVersion": 1` in their manifest get this `context` in every hook. It only changes with a new API version, except `internals`.

| Property                                     | Description                                                                                                                                                                |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiVersion`                                 | `1`                                                                                                                                                                        |
| `plugin`                                     | `{ id, name, version, path, isDev }`                                                                                                                                       |
| `log.debug()`, `info()`, `warn()`, `error()` | Write to the server log, prefixed with the plugin name                                                                                                                     |
| `events.on(name, handler)`                   | Run `handler(payload)` after a [server event](#server-events). Returns a function that removes the handler. Can only be called while the plugin starts or runs.            |
| `events.names`                               | The names of all server events                                                                                                                                             |
| `storage.get(key)`                           | A copy of the stored value, or `undefined`                                                                                                                                 |
| `storage.set(key, value)`                    | Store a JSON value (string, number, boolean, null, array or object). Returns a promise. `undefined` deletes the key.                                                       |
| `storage.update(key, fn)`                    | Store what `fn(value)` returns, where `value` is the stored value, with no other write in between. `fn` cannot be async. Use it when the new value depends on the old one. |
| `storage.delete(key)`, `storage.getAll()`    | Delete a key; get a copy of all stored values                                                                                                                              |
| `getConfig()`                                | A copy of the saved settings, passwords included                                                                                                                           |
| `libraryItems.get(id)`                       | The library item as the API returns it, or `null`                                                                                                                          |
| `users.get(id)`                              | `{ id, username, type, isActive }`, or `null`                                                                                                                              |
| `user`                                       | `onAction` only: `{ id, username, type }` of the user who ran the action                                                                                                   |
| `libraryItem`                                | `onAction` only, for `item.*` targets: the library item, as from `libraryItems.get`                                                                                        |
| `internals`                                  | `{ Logger, Database, SocketAuthority, TaskManager, ShareManager, RssFeedManager, PodcastManager }`. Server internals: **not** stable, they can change in any release.      |

Storage is kept in the database with the plugin's settings, and survives updates and reinstalls. Keys are strings of 1 to 200 characters, and all stored values together can be at most 1,048,576 characters of JSON. Writes are saved one after another, in the order they were made. Until a write is saved, `get` returns the old value, and hooks and event handlers run at the same time. So `set('list', [...get('list'), item])` can lose items when two handlers do it at once: use `update('list', (list = []) => [...list, item])`.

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

Plugins without `apiVersion`, like the ones written for the first proposal in discussion #3744, get server internals instead of the plugin API. They keep working, but they use parts of the server that can change in any release, so new plugins should use version 1.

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

| Route                                  | Access | Description                                                                                                                                                                                                                         |
| -------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/plugins`                     | admin  | Every plugin folder found, with status, errors, manifest and settings. Passwords are left out: `secretsSet` lists the password fields that have a value. Also `pluginsPath`, `devPluginsPath`, `loadError` and the server `events`. |
| `GET /api/plugins/:id`                 | admin  | One plugin                                                                                                                                                                                                                          |
| `POST /api/plugins/:id/config`         | admin  | Body `{ "config": { ... } }`. Validates the settings, calls `onConfigSave` if the plugin runs, and saves them. An empty password keeps the saved one, `null` removes it.                                                            |
| `POST /api/plugins/:id/enable`         | root   | Body `{ "hash": "..." }`, the `hash` from `GET /api/plugins`, needed when the plugin needs approval. Approves and starts the plugin. `409` if the files changed.                                                                    |
| `POST /api/plugins/:id/disable`        | root   | Stops the plugin until it is enabled again                                                                                                                                                                                          |
| `POST /api/plugins/:id/reload`         | root   | Stops the plugin, reads its files again, and starts it if it is enabled and approved                                                                                                                                                |
| `DELETE /api/plugins/:id?deleteData=1` | root   | Stops the plugin and deletes its folder. With `deleteData=1`, also its settings and storage.                                                                                                                                        |
| `POST /api/plugins/reload`             | root   | Stops all plugins, reads the plugins folders again and starts the enabled ones                                                                                                                                                      |
| `POST /api/plugins/:id/action`         | users  | Body `{ "extension": "name", "entityId": "<library item id>", "data": { ... } }`. Runs `onAction`.                                                                                                                                  |
| `GET /api/plugins/extensions`          | users  | The extensions the user can use, grouped by plugin                                                                                                                                                                                  |
| `GET /api/plugins/repositories`        | admin  | The plugin repositories                                                                                                                                                                                                             |
| `POST /api/plugins/repositories`       | root   | Body `{ "url": "..." }`. Downloads the index and adds the repository if the index is valid.                                                                                                                                         |
| `DELETE /api/plugins/repositories/:id` | root   | Removes a repository. Its plugins stay installed.                                                                                                                                                                                   |
| `GET /api/plugins/catalog?refresh=1`   | admin  | The plugins in all repositories, with what can be installed. `refresh=1` downloads the indexes again.                                                                                                                               |
| `POST /api/plugins/install`            | root   | Body `{ "repositoryId": "...", "pluginId": "...", "version": "1.0.0" }`. Installs or updates a plugin. Without `version`, installs the newest version that works with this server.                                                  |

When plugins are enabled, the login and `POST /api/authorize` responses include `plugins`: each running plugin's `id`, `name`, `version` and the `extensions` the user can use. Plugin settings are never sent to non-admin users.

When plugins start, stop or change, the server sends the socket event `plugins_updated`, without data, to all clients. Clients then load `GET /api/plugins/extensions` again.

## Not done yet

- Running plugins outside the server process, and permissions declared in the manifest. Plugins can still do anything the server can, and an unhandled promise rejection in a plugin stops the server.
- More extension targets (other pages and entities), and extensions in the mobile apps.
- Translations for plugin text (`localization` in the manifest).
- Per-user plugin settings.
- Signed plugins. A repository's index and its zips usually come from the same place, so whoever controls a repository can serve any code.
