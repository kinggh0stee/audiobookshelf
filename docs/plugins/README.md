# Plugins (experimental)

Plugins add features to Audiobookshelf that do not belong in the core server. This implements the design proposed in [discussion #3744](https://github.com/advplyr/audiobookshelf/discussions/3744). The plugin API is experimental and will change.

> **Security:** plugins run inside the server process with full access to the database, the file system and the network. A broken plugin can stop the server. Only install plugins you trust.
>
> Users with upload permission can write files in library folders. The server refuses uploads whose real destination, after following symlinks, is inside the plugins folder, even when plugins are off. It also loads no plugins when the plugins folder is inside a library folder or contains one. Keep the metadata folder outside your library folders.

## Enabling plugins

Plugins are off by default. To turn them on, set the environment variable `ALLOW_PLUGINS=1`. In development, add `AllowPlugins: true` to the config exported by `dev.js`.

When plugins are on, admins see a **Plugins** page in the settings of the web client. The web client screens are a separate change in [audiobookshelf-client-react](https://github.com/audiobookshelf/audiobookshelf-client-react). Without them, plugins are managed with the [HTTP API](#api).

## Installing a plugin

1. Put the plugin folder in `{metadata}/plugins/`, for example `/metadata/plugins/example-plugin/`. The folder name does not matter; plugins are identified by the `id` in their manifest.
2. Restart the server.

Plugins are loaded when the server starts. The Plugins page lists every folder found, with the reason for any plugin that failed to load.

A plugin's settings are stored in the `plugins` table and are kept if the plugin folder is removed, so reinstalling a plugin keeps its settings.

See [`example-plugin`](example-plugin) for a working plugin.

## Plugin folder

```
example-plugin/
├── manifest.json   required, describes the plugin
├── index.js        required, the plugin code (CommonJS)
└── ...             any other files the plugin needs
```

## manifest.json

```json
{
  "id": "4f0e7e0c-5b52-4c38-9a5f-2b8a1f0d6c11",
  "name": "Example Plugin",
  "version": "1.0.0",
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

| Key                     | Required | Description                                                                               |
| ----------------------- | -------- | ----------------------------------------------------------------------------------------- |
| `id`                    | yes      | A UUID that identifies the plugin. Generate it once and never change it.                  |
| `name`                  | yes      | Display name                                                                              |
| `version`               | yes      | [semver](https://semver.org) version, e.g. `1.0.0`                                        |
| `owner`                 | no       | Who made the plugin                                                                       |
| `description`           | no       |                                                                                           |
| `repositoryUrl`         | no       | http(s) URL, linked from the plugin settings page                                         |
| `documentationUrl`      | no       | http(s) URL, linked from the plugin settings page                                         |
| `requiredServerVersion` | no       | semver range. The plugin is not loaded on other server versions.                          |
| `config`                | no       | Settings form shown to admins on the plugin settings page: `description` and `formFields` |
| `extensions`            | no       | UI extension points, see [Extensions](#extensions)                                        |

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

`password` fields hide the value while it is typed. The value is stored as plain text and the API returns it to admins, as it does the SMTP password in the email settings.

The server validates submitted values against the form fields before calling the plugin: unknown keys are dropped, numbers are converted, values longer than `maxLength` are rejected, and empty optional values become `""` (text types), `null` (number and select) or `false` (checkbox).

Default config values are saved when the plugin is first loaded, and defaults for fields added in a new plugin version are filled in on the next start.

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

When a user clicks an extension the client shows the prompt (if there is one), then sends the action to the server, which calls the plugin's `onAction`. The message or error the plugin returns is shown to the user.

## index.js

```js
// Required: called once when the server starts
module.exports.init = async (context) => {}

// Required if the manifest has extensions: called when a user runs an extension
module.exports.onAction = async (context, actionName, target, data) => {
  return { message: 'Done' } // or { error: 'Something went wrong' }
}

// Optional: called when an admin saves the plugin settings, before they are stored
module.exports.onConfigSave = async (context, config) => {
  // return { error: '...' } to reject the settings
}
```

| Hook           | Arguments                           | Notes                                                                                                                                                               |
| -------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init`         | `context`                           | Awaited during server start, so keep it short. If it throws or takes longer than 30 seconds, the plugin is marked as failed. No socket clients are connected yet.   |
| `onAction`     | `context, actionName, target, data` | `data` holds the validated prompt values. Return `{ message }` to show a message, or `{ error }` to fail.                                                           |
| `onConfigSave` | `context, config`                   | `config` holds the validated settings. The server stores them after the hook returns, unless it returns `{ error }`. Stored keys that are not form fields are kept. |

If a hook throws, the error is logged, the request fails with a generic message and the server keeps running. Errors from code that runs later, such as a Sequelize hook registered in `init`, are not caught for you. Catch them yourself: **an unhandled promise rejection stops the server.**

### context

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
| `user`            | `onAction` only: the user who ran the action                                                                                                                                                                                                                                               |
| `libraryItem`     | `onAction` only, for `item.*` targets: the library item                                                                                                                                                                                                                                    |

`Database` and the managers are server internals, not a stable API. They can change in any release.

## API

All routes return `404` when plugins are not enabled.

| Route                          | Access | Description                                                                                                  |
| ------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------ |
| `GET /api/plugins`             | admin  | Every plugin folder found, with load errors, manifests and config, and `loadError` if no plugins were loaded |
| `GET /api/plugins/:id`         | admin  | One loaded plugin                                                                                            |
| `POST /api/plugins/:id/config` | admin  | Body `{ "config": { ... } }`. Validates, calls `onConfigSave`, stores the config.                            |
| `POST /api/plugins/:id/action` | users  | Body `{ "extension": "name", "entityId": "<library item id>", "data": { ... } }`. Runs `onAction`.           |

When plugins are enabled, the login and `POST /api/authorize` responses include `plugins`: each loaded plugin's `id`, `name`, `version` and the `extensions` the user can use. Plugin config is never sent to non-admin users.

## Not done yet

- Installing, updating, enabling and disabling plugins from the web client. Plugins are loaded only at server start.
- More extension targets (other pages and entities), and extensions in the mobile apps.
- Translations for plugin text (`localization` in the manifest).
- Per-user plugin settings.
- Running plugins outside the server process, and permissions declared in the manifest.
- Restoring a backup replaces the database connection without re-running plugin `init`; restart the server after a restore.
