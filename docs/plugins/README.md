# Plugins (experimental)

Plugins add features to Audiobookshelf that do not belong in the core server. This implements the design proposed in [discussion #3744](https://github.com/advplyr/audiobookshelf/discussions/3744). The plugin system is experimental: plugins written for plugin API version 1 keep working while the server supports that version, but everything else can change.

> **Security:** plugins for plugin API version 1 run in their own process, limited to the [permissions](#isolation-and-permissions) they ask for. The limits catch mistakes, and keep a plugin away from the server's database, files and secrets, but they are not a sandbox: a plugin written to get around them can. Plugins that ask for full access, and plugins for API version 0, run inside the server process with full access to the database, the file system and the network. Only install plugins, and only add plugin repositories, that you trust.
>
> Users with upload permission can write files in library folders. The server refuses uploads whose real destination, after following symlinks, is inside a plugins folder, even when plugins are off. It also loads no plugins when a plugins folder is inside a library folder or contains one. Keep the metadata folder outside your library folders.

- [Enabling plugins](#enabling-plugins)
- [Managing plugins](#managing-plugins)
- [Plugin repositories](#plugin-repositories)
- [Isolation and permissions](#isolation-and-permissions)
- [Writing a plugin](#writing-a-plugin)
- [Tools for plugin authors](#tools-for-plugin-authors)
- [HTTP API](#http-api)
- [For app developers](#for-app-developers)
- [Not done yet](#not-done-yet)

## Enabling plugins

Plugins are off by default. To turn them on, set the environment variable `ALLOW_PLUGINS=1`. In development, add `AllowPlugins: true` to the config exported by `dev.js`.

When plugins are on, admins see a **Plugins** page in the settings of the web client. The web client screens are a separate change in [audiobookshelf-client-react](https://github.com/audiobookshelf/audiobookshelf-client-react). Without them, plugins are managed with the [HTTP API](#http-api).

| Environment variable        | Description                                                                                                                  |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `ALLOW_PLUGINS`             | `1` turns plugins on                                                                                                         |
| `DEV_PLUGINS_PATH`          | A second plugins folder, for plugin development. See [Development plugins folder](#development-plugins-folder).              |
| `ALLOW_UNSANDBOXED_PLUGINS` | `1` runs plugins that should be isolated on servers that cannot isolate them. See [The plugin process](#the-plugin-process). |
| `PLUGIN_MEMORY_LIMIT_MB`    | Memory limit of each plugin process, in MB. Defaults to `512`. See [The plugin process](#the-plugin-process).                |

## Managing plugins

The Plugins page has three tabs:

- **Installed**: every plugin folder the server found, with its status. The root user can also [install a plugin from a zip file or a link](#installing-from-a-file-or-a-link) here.
- **Available**: plugins in the plugin repositories you added, to install or update.
- **Repositories**: the plugin repositories.

Admins can see all of it and change plugin settings. Only the root user can install, update, enable, disable, reload and uninstall plugins, and add or remove repositories. None of it needs a server restart.

| Status         | Meaning                                                                                                                 |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Running        | The plugin's `init` finished, and its extensions, pages, event handlers, jobs, routes and metadata providers are active |
| Starting       | `init` is running                                                                                                       |
| Disabled       | Stopped by the root user. It stays stopped after a restart.                                                             |
| Needs approval | Plugin files the root user has not approved yet. The plugin's code has not run.                                         |
| Failed         | The plugin could not be read or started: invalid manifest, missing `index.js`, `init` threw or took too long, …         |
| Restarting     | The plugin's process stopped unexpectedly. It starts again after a short wait. See [Crashes](#crashes).                 |

### Approval

The server never runs plugin code that the root user has not approved. When a plugin is enabled, the server stores a sha256 hash of all its files (`.git` folders are skipped; at most 20,000 files and 512 MB). Every time the plugin starts or is reloaded, the server hashes the files again. If they changed, for example because someone copied a different version into the plugins folder, the plugin does not start and shows **Needs approval** until the root user approves the new files.

The approve button sends the hash that the page showed. If the files changed after the page loaded, the server refuses, so the files that get approved are the ones that were checked.

The Plugins page lists the [permissions](#isolation-and-permissions) each plugin asks for, and the confirm prompt repeats them before a plugin is enabled or installed.

Plugins installed from a repository, a zip file or a link by the root user are approved when they are installed. Plugins in the development plugins folder need no approval.

### Signatures

Plugin authors can [sign their plugins](#sign-a-plugin) with an Ed25519 key. The signature is in `signature.json` at the top of the plugin folder, and covers the plugin's id, its version and all its other files. The Plugins page shows whether each plugin is signed, and with which key.

The server checks the signature whenever a plugin is installed, updated or approved, whether it comes from a repository, a zip file or a link:

- A plugin with an invalid signature, for example one whose files were changed after it was signed, is refused.
- The first signed version that is installed decides the plugin's key. Later versions must be signed with the same key, or with a trusted key. An update that is not signed, or is signed with another key, is refused, so whoever takes over a repository or a download link cannot replace the plugin with their own code. They could still offer an older version that the author signed, so check the version when you update. The key is kept when the plugin is uninstalled without deleting its data.
- A repository can list the key a plugin's releases are signed with. Releases that are not signed with it are refused.
- **Trusted keys**, on the Signing tab, are the public keys of authors the root user trusts. Plugins signed with one show the name the root user gave it. An update signed with a trusted key can replace the key a plugin was signed with, for example when its author moved to a new key.
- With **Require signatures** on, only plugins signed with a trusted key, or with the key their installed version was signed with, can be installed, updated or approved. Anyone can make a key and sign a plugin with it, so a signature with a key you have not trusted does not count, also when a repository lists that key. Plugins that were approved before keep running.

Plugins in the development plugins folder are not checked. A key id, such as `1a2b 3c4d 5e6f 7a8b`, is the first 16 hex digits of the sha256 of the public key.

A signature says who made a plugin, not that its code is safe. Check the permissions a plugin asks for whether it is signed or not.

### Installing from a file or a link

Plugins that are not in a repository can be installed from their zip file. On the **Installed** tab, the root user either clicks **Upload zip file**, or enters a link to the zip and clicks **Check plugin**.

1. The server downloads or receives the zip (at most 100 MB) and unpacks it into a temporary folder in the plugins folder. The zip can hold the plugin files at its root or in one folder, as release zips usually do.
2. It checks `manifest.json`, that `index.js` exists and that the plugin works with this server. None of the plugin's code runs.
3. The page shows the plugin's name, version and [permissions](#isolation-and-permissions), and whether it replaces an installed version. **Install** or **Update** installs it the same way as from a repository: the files are approved with the permissions that were shown, the plugin starts, and an update that fails to start is rolled back.

Cancelling removes the temporary folder. The server also removes a checked plugin that is not installed within 30 minutes, and keeps at most 5 waiting at once.

The page also gets warnings to show before an update: when the installed plugin came from somewhere else, when the new version is older, and when it is signed with another (trusted) key. A plugin's `id` is only what its author wrote in the manifest, and the new files get the settings, passwords and data of the installed plugin with that `id`. The warnings are written to the plugin's log too.

The Installed tab shows where each plugin came from: the link, without its query because that can hold an access token, or the name of the file. Repositories treat such a plugin like one [installed by hand](#installing-a-plugin-by-hand): a repository that has it offers its updates. Uploading or linking a new version of a plugin that came from a repository replaces it too, and it is then no longer tied to that repository.

> A link that uses http is marked in the confirm prompt: anyone on the network path could change the plugin on the way to your server. There is no sha256 to check a link or a file against, so only install zips from people you trust.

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

A restore keeps which plugins are approved and enabled, where they were installed from, the keys they were signed with, the list of plugin repositories and the signing settings, as they were before the restore. Plugin settings and stored data come from the backup. A plugin that was installed after the backup was made keeps running, but starts with its default settings and no stored data. A plugin that was not in the database before the restore needs approval again. All plugins are stopped during the restore and started again after it, also when it fails.

### Development plugins folder

Set `DEV_PLUGINS_PATH` to a folder to load plugins from it too. Plugins in it run without approval, and the server reloads a plugin when its files change: half a second after the last change, so an editor that saves several files causes one reload. Folders that are added to it or removed from it are found too. Changes to hidden files and folders, `node_modules` and files whose names end with `~` are ignored. Plugin folders that are symlinks are watched at their real path, so you can link a plugin you work on somewhere else. **Reload** still works, for example when the folder is on a network share where changes are not seen.

Development plugins cannot be uninstalled from the web client. Use the folder only on development servers: anyone who can write to it can run code on the server.

### Plugin logs

Each plugin's settings page shows its recent log lines: what it logged with `context.log`, what its process printed, and what the server logged about it, such as errors from its hooks, crashes, and results that the server rejected. New lines appear as they are written. You can filter them by level, copy them and clear them. The server keeps the last 500 lines of each plugin in memory, so they are gone after a restart. The server log keeps all of them.

## Plugin repositories

A plugin repository is a JSON file, the repository index, that lists plugins and where to download them. It can be hosted anywhere that serves files over https, such as GitHub Pages.

To use one, the root user adds the URL of its index on the **Repositories** tab. Its plugins then show on the **Available** tab, with their versions and changelogs. **Install** downloads the chosen version, checks it and starts it:

1. The zip is downloaded, and its sha256 must match the one in the index.
2. Its `manifest.json` must have the `id` and `version` that the index lists.
3. The plugin folder is replaced, the files are approved and the plugin starts. If an update fails to start, the previous version is put back.

The Available tab shows the [permissions](#isolation-and-permissions) of each version, from the index, and the confirm prompt repeats them. The plugin starts only if its manifest asks for no more than those, plus the permissions of the installed version it replaces. Otherwise it is installed but shows **Needs approval**, so a repository cannot get more permissions than it listed. When the index does not list the permissions of a version, a plugin that asks for any waits for approval.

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
      "publicKey": "1PoO/xa9UZPedDVc0R3E981sSWehQzsIPKAEZqcG1Q8=",
      "releases": [
        {
          "version": "1.0.0",
          "apiVersion": 1,
          "requiredServerVersion": ">=3.0.0",
          "downloadUrl": "releases/example-plugin-1.0.0.zip",
          "sha256": "9f2c…",
          "permissions": { "network": ["api.example.com"] },
          "changelog": "First release",
          "releasedAt": "2026-12-01"
        }
      ]
    }
  ]
}
```

| Key                                           | Required | Description                                                                                                     |
| --------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------- |
| `name`                                        | yes      | Name of the repository                                                                                          |
| `description`                                 | no       |                                                                                                                 |
| `plugins`                                     | yes      | Array of plugins                                                                                                |
| `plugins[].id`                                | yes      | The `id` in the plugin's manifest                                                                               |
| `plugins[].name`                              | yes      |                                                                                                                 |
| `plugins[].owner`, `description`              | no       |                                                                                                                 |
| `plugins[].repositoryUrl`, `documentationUrl` | no       | http(s) URLs, linked on the Available tab                                                                       |
| `plugins[].publicKey`                         | no       | The key the plugin's releases are [signed](#signatures) with. Releases that are not signed with it are refused. |
| `plugins[].releases`                          | yes      | Array of releases, in any order                                                                                 |
| `releases[].version`                          | yes      | semver version. Must match the `version` in the zip's manifest.                                                 |
| `releases[].apiVersion`                       | no       | Plugin API version the release uses. Defaults to `0`.                                                           |
| `releases[].requiredServerVersion`            | no       | semver range of the server versions the release works with                                                      |
| `releases[].downloadUrl`                      | yes      | URL of the zip, absolute or relative to the index URL                                                           |
| `releases[].sha256`                           | yes      | sha256 of the zip, in hex, for example from `sha256sum`                                                         |
| `releases[].permissions`                      | no       | The `permissions` in the release's manifest, shown before installing                                            |
| `releases[].changelog`                        | no       | Shown under the version                                                                                         |
| `releases[].releasedAt`                       | no       | Date, for example `2026-12-01`                                                                                  |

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

## Isolation and permissions

Plugins for plugin API version 1 run in their own Node.js process, one for each plugin, unless they ask for full access. A plugin's process can only do what the plugin asks for in `permissions` in its manifest:

```json
"permissions": {
  "network": ["api.example.com", "*.example.org:443", { "configField": "webhookUrl" }],
  "events": ["mediaProgress.finished"],
  "libraryItems": true,
  "users": true
}
```

| Permission     | Lets the plugin                                                                                                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `network`      | Connect to these hosts, see [Network](#network)                                                                                                                                   |
| `events`       | Handle these [server events](#server-events)                                                                                                                                      |
| `libraryItems` | Read any library item with `context.libraryItems.get`                                                                                                                             |
| `users`        | Look up any user with `context.users.get`. Without it, a plugin still gets the id, username and account type of users who saved settings for it, and of the user a hook runs for. |
| `fullAccess`   | Run inside the server process, with `context.internals` and full access to the database, the file system and the network. See below.                                              |
| `htmlPages`    | Show [HTML pages](#html-pages) with its own HTML and scripts, in a sandboxed frame                                                                                                |

Without permissions, a plugin can use its own settings and storage, the settings and storage it keeps for each user, and its data folder. Hooks also get the user who ran an action, opened a page or sent a request, and what an extension was used on, whatever the permissions.

A plugin that needs something the plugin API does not offer, such as `context.internals`, asks for `"fullAccess": true` and runs inside the server, as plugins for API version 0 always do. Full access includes every other permission. Plugins that run inside the server can stop the server, for example with an unhandled promise rejection or a loop that never ends, and see everything the server can.

Some things a plugin returns make the server or a browser connect somewhere, whatever its `network` permission says: the server downloads the `cover` of a match from a [metadata provider](#metadata-providers) and browsers show it, and panels and pages can have links that a user can click. A plugin could put data it has in such an address. So the `network` permission limits what a plugin can do on its own, but it does not prove that nothing leaves the server.

When a plugin asks for something it has no permission for, the call throws an error that names the permission, so plugin authors find out while testing.

### The plugin process

- **Files**: the process can only read the plugin's folder and its data folder, `{metadata}/plugins/.data/{plugin id}`, and only write its data folder. It cannot start other processes or worker threads, or load native addons. These limits come from the Node.js [permission model](https://nodejs.org/api/permissions.html). The data folder is the process's working directory and `HOME`, and `context.plugin.dataPath` holds its path. Its `tmp` folder is the temporary folder, emptied each time the plugin starts. The data folder is kept when the plugin is updated or uninstalled, unless its data is deleted too.
- **Environment**: the process gets `NODE_ENV`, `TZ`, `LANG` and `LC_ALL`, and none of the server's other environment variables. On Windows it also gets `SystemRoot`, `windir` and `SystemDrive`, with `USERPROFILE`, `HOMEDRIVE` and `HOMEPATH` set to its data folder, and an empty `PATH`, `USERNAME`, `USERDOMAIN` and `LOGONSERVER`, because Node.js would otherwise copy those from the server.
- **Memory**: each process can use up to 512 MB of JavaScript memory. `PLUGIN_MEMORY_LIMIT_MB` changes the limit for all plugins.
- **Logs**: what the plugin writes to `context.log`, and to `console`, is written to the server log with the plugin's name. Lines are cut at 10,000 characters. After 1,000 lines or 500,000 characters within a minute, the rest of that minute is left out, and the log says how many lines were.
- **API calls**: the server runs at most 50 calls from a plugin at the same time. More calls wait.
- **Stopping**: when the plugin stops, the server calls `shutdown`, then ends the process. Its timers and connections end with it.

> The permission model is not available when the server runs from the single-file executable that `pkg` builds, as in the Windows and Debian packages. Nothing then stops a plugin's process from reading the server's files, starting other processes or getting around the network limits, so plugins that should run in their own process do not start there. Run the server with Docker or Node.js to use them. If you trust your plugins with everything the server can access, set `ALLOW_UNSANDBOXED_PLUGINS=1` to run them anyway.

#### Crashes

When a plugin's process exits on its own, for example after an uncaught error or an unhandled promise rejection, the plugin shows **Restarting** and starts again after 1, 5, 15, 30 and 60 seconds for the 1st to 5th crash. After a 6th crash within 10 minutes, it is marked as failed until the root user reloads it. A process that does not answer the server for 60 seconds, for example because the plugin is stuck in a loop, is ended and restarted the same way. The server keeps running in all of these cases.

Before a restart the server reads the plugin's files again. If they changed, the plugin waits for approval.

#### Network

A plugin can connect to the hosts in `permissions.network`:

| Entry                                            | Allows                                                                                                                                         |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `"api.example.com"`, `"192.168.1.10"`, `"[::1]"` | That host, on any port. Names are compared as written: `example.com` does not allow `www.example.com`.                                         |
| `"api.example.com:443"`                          | That host, on that port only                                                                                                                   |
| `"*.example.com"`                                | Every subdomain of `example.com`, not `example.com` itself                                                                                     |
| `{ "configField": "webhookUrl" }`                | The host and port of the URL in that setting, which must be a text or password field in `config`. It changes when an admin saves the settings. |
| `"*"`                                            | Any host. Shown to the root user as a warning.                                                                                                 |

Hosts are checked when the plugin opens a connection, with `fetch`, `http`, `https`, `net`, `tls` or WebSocket libraries, against the host name it connects to before it is resolved. Listening for connections, UDP and local sockets are not allowed. On Node.js 25 and later, a plugin with no entries in `permissions.network` has no network access at all, through the Node.js permission model.

> The network limits are a guard against mistakes, not a firewall. A plugin can get around them, for example by giving a connection its own DNS lookup, or by changing Node.js internals, and DNS queries are not limited. Use a firewall or a container to limit the network of the server itself.

## Writing a plugin

The quickest start is [`create-plugin.js`](#create-a-plugin), which copies the starter plugin and gives it its own `id`. A copy made by hand needs a new `id` too: a server runs only one plugin with the same `id`. These examples work and are tested:

| Example                                                          | Shows                                                                                                                                                       |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`starter-plugin`](starter-plugin)                               | The smallest useful plugin: a setting, an action on the item page, storage for each user, and tests                                                         |
| [`example-plugin`](example-plugin)                               | Most of the plugin API: a prompt, panels, a page with a table and buttons, a job, an API route, settings for each user, translations and server events      |
| [`example-metadata-provider`](example-metadata-provider)         | A metadata provider for **Match**                                                                                                                           |
| [`example-discord-notifications`](example-discord-notifications) | Posts new books, new podcast episodes and finished books to a Discord channel. Batches messages, handles rate limits, and lets each user opt in.            |
| [`example-progress-webhook`](example-progress-webhook)           | Sends listening progress to a webhook for another service. Throttles updates, queues failed ones and retries them in a job, and shows each user their syncs |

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
  "permissions": { "network": ["api.example.com"] },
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
| `permissions`           | no       | What the plugin needs, see [Isolation and permissions](#isolation-and-permissions)                                             |
| `config`                | no       | Settings form shown to admins on the plugin settings page: `description` and `formFields`                                      |
| `userConfig`            | no       | Settings form each user fills in for themselves, see [Settings for each user](#settings-for-each-user)                         |
| `extensions`            | no       | UI extension points, see [Extensions](#extensions)                                                                             |
| `pages`                 | no       | Pages in the web client, see [Pages](#pages)                                                                                   |
| `jobs`                  | no       | Scheduled jobs, see [Scheduled jobs](#scheduled-jobs)                                                                          |
| `routes`                | no       | API routes, see [API routes](#api-routes)                                                                                      |
| `metadataProviders`     | no       | Metadata providers for Match and cover search, see [Metadata providers](#metadata-providers)                                   |
| `localization`          | no       | Translations, see [Translations](#translations)                                                                                |

`permissions`, `userConfig`, `pages`, `jobs`, `routes`, `metadataProviders`, and the extension targets other than `item.detail.actions`, need `"apiVersion": 1`. Unknown keys are ignored. A manifest that fails validation is reported on the Plugins page.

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

### Pages

A plugin can add pages to the web client, such as reports or tools for admins. The plugin describes the page as blocks of text, tables, forms and buttons, and the web client shows them in its own style. These pages contain no HTML or scripts, so a page cannot change the rest of the web client, and the same description could be shown by the mobile apps. For what blocks cannot show, such as charts, a plugin can use its own [HTML pages](#html-pages) instead.

```json
"pages": [{ "name": "reports", "label": "Issue reports", "labelKey": "PageReports", "icon": "report", "access": "admin" }]
```

| Key        | Required | Description                                                                                                                       |
| ---------- | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `name`     | yes      | Starts with a letter, then letters, numbers, `_` or `-`                                                                           |
| `label`    | yes      | Shown in the menu and as the default title                                                                                        |
| `labelKey` | no       | [Translation](#translations) key of the label                                                                                     |
| `icon`     | no       | A [Material Symbols](https://fonts.google.com/icons) icon name, like `bar_chart`                                                  |
| `access`   | no       | `user` (every user), `admin` (admins and the root user) or `root`. Defaults to `admin`. Checked by the server for every call.     |
| `html`     | no       | An `.html` file in the plugin's `ui` folder, see [HTML pages](#html-pages). The page shows that file instead of calling `onPage`. |

Pages are listed in the plugin page menu, the extension icon in the app bar, for the users who can open them, and on the plugin settings page. Each page is at `/plugins/{plugin id}/{page name}` in the web client.

When a user opens a page, the server calls `onPage(context, pageName, request)`. `request.language` is the language of the web client, such as `de`. The hook returns the title and blocks of the page:

```js
module.exports.onPage = async (context, pageName, request) => {
  const reports = context.storage.get('reports') || []
  return {
    title: 'Issue reports',
    blocks: [
      { type: 'stats', items: [{ label: 'Open reports', value: reports.length }] },
      {
        type: 'table',
        columns: [
          { key: 'title', label: 'Item' },
          { key: 'issue', label: 'Issue' }
        ],
        rows: reports.map((r) => ({ id: r.id, title: r.title, issue: r.issue })),
        rowActions: [{ name: 'resolve', label: 'Resolve', style: 'success' }],
        emptyText: 'No open reports'
      },
      { type: 'buttons', buttons: [{ name: 'resolveAll', label: 'Resolve all', style: 'error', confirm: 'Resolve all reports?' }] }
    ]
  }
}

module.exports.onPageAction = async (context, pageName, actionName, data) => {
  if (actionName === 'resolve') {
    await context.storage.update('reports', (reports = []) => reports.filter((r) => r.id !== data.rowId))
    return { message: 'Report resolved' }
  }
  if (actionName === 'resolveAll') {
    await context.storage.set('reports', [])
    return { message: 'All reports resolved' }
  }
  return { error: `Unknown action "${actionName}"` }
}
```

| Block     | Keys                                                                                                                                                                                                                               |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `heading` | `text`                                                                                                                                                                                                                             |
| `text`    | `text`, `style`: `normal`, `muted`, `success`, `warning` or `error`. Line breaks are kept.                                                                                                                                         |
| `stats`   | `items`: `[{ label, value }]`, shown as tiles                                                                                                                                                                                      |
| `table`   | `columns`: `[{ key, label }]`. `rows`: objects with a value for each column key. `rowActions`: buttons on each row, see below. Each row needs a unique `id` when there are row actions. `emptyText`: shown when there are no rows. |
| `links`   | `links`: `[{ label, url }]` with http(s) URLs, opened in a new tab                                                                                                                                                                 |
| `form`    | `name`, `formFields` (see [Form fields](#form-fields)), `values` to show in the fields, `submitLabel`. Password fields always start empty.                                                                                         |
| `buttons` | `buttons`: `[{ name, label, style, confirm, data }]`                                                                                                                                                                               |

Buttons and row actions have a `name`, a `label`, a `style` (`primary`, `success` or `error`) and an optional `confirm` message that the user must accept first. A button's `data`, any JSON object, is passed to `onPageAction`. Names of forms, buttons and row actions must be unique on the page.

When a user submits a form or clicks a button or row action, the server calls `onPage` again for that user and checks that the action is on the page and, for a row action, that the row is in the table. It checks form values against the form's fields. Then it calls `onPageAction(context, pageName, actionName, data)`, where `data` holds the form values, the button's `data`, or `{ rowId }` for a row action. The web client shows the returned `message` or `error`, then loads the page again.

Values in tables and tiles can be strings, numbers, booleans or `null`. A page can have at most 100 blocks, tables at most 500 rows and 20 columns, and cells at most 2,000 characters. A page that breaks the rules is not shown, and the error is written to the server log.

#### HTML pages

A page with `html` shows a file from the plugin's `ui` folder, with the plugin's own HTML, CSS and scripts. The plugin needs the `htmlPages` permission, which the root user approves like the others. The example plugin's "Issue report chart" is one:

```json
"permissions": { "htmlPages": true },
"pages": [{ "name": "reportChart", "label": "Issue report chart", "icon": "bar_chart", "access": "admin", "html": "report-chart.html" }]
```

```html
<!-- ui/report-chart.html -->
<link rel="stylesheet" href="_abs/style.css" />
<script src="_abs/frame.js"></script>
<p id="summary">Loading…</p>
<script>
  abs.ready.then(async (context) => {
    const { reports } = await abs.get('/reports') // the plugin's own route, GET /reports
    document.getElementById('summary').textContent = `${reports.length} open report(s)`
  })
</script>
```

The web client shows the file in a sandboxed frame. The page cannot get to the web client or the user's session:

- It runs with an opaque origin, also when its link is opened on its own: it cannot read the web client's page, storage or cookies.
- It cannot make requests: `fetch`, XHR, WebSocket and loading anything from other sites are blocked. It can load the files in the plugin's `ui` folder, and images and fonts from `data:` URLs.
- It cannot open popups, navigate the web client or submit forms to other pages.
- It cannot leave for another site: with plugins on, the server tells browsers that frames in the web client can only show pages of the server itself.

Instead, the page asks the web client to do things for it, with the script the server adds at `_abs/frame.js`:

| Call                                                                                                             | What it does                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `abs.ready`                                                                                                      | A promise of `{ pluginId, page, language, user: { id, username, type } }`, also at `abs.context`. Wait for it before the other calls.                                                                                                                                       |
| `abs.get(path)`, `abs.post(path, body)`, `abs.put`, `abs.patch`, `abs.delete`, `abs.request(method, path, body)` | Calls one of the plugin's [API routes](#api-routes) as the user, such as `abs.get('/reports')` for `GET /api/plugins/{plugin id}/routes/reports`. Resolves with the response body. Rejects with an `Error` with the server's message and `status`. Other paths are refused. |
| `abs.toast(message, type)`                                                                                       | Shows a toast. `type` is `info`, `success`, `warning` or `error`.                                                                                                                                                                                                           |
| `abs.navigate(path)`                                                                                             | Opens a page of the web client: `/item/…`, `/author/…`, `/library/…`, `/collection/…`, `/playlist/…` or `/plugins/…`.                                                                                                                                                       |
| `abs.openLink(url)`                                                                                              | Opens an http(s) link in a new tab, after the user confirms.                                                                                                                                                                                                                |
| `abs.onContextChange(listener)`                                                                                  | Calls `listener(context)` when the user changes the language.                                                                                                                                                                                                               |

The frame's height follows the page's content. `_abs/style.css` styles text, buttons, form fields and tables like the web client, with colors in CSS variables such as `--abs-accent`. Using it is optional.

Things to know:

- Only users who can open the page get its link, which is signed by the server and works for 12 hours. The link gives access to all files in the `ui` folder, so keep data out of them: load it from a route, which checks `access` for every request.
- Show data from users as text, with `textContent`, not `innerHTML`: a script injected into the page can do anything the page can, including calling the plugin's routes as the user.
- These limits come from the browser. They stop a page from sending data to other sites in the ways above, but they are not a guarantee: not every browser can block WebRTC connections, for example. Approving `htmlPages` means trusting the plugin with what its pages show.
- Files named `_abs/…` are added by the server: a plugin's own files cannot use that folder name.
- Apps that cannot show HTML pages open them in the web client. Plugin pages list `type`: `html` or `blocks`.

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

The plugin settings page lists the jobs with their schedule, next run and last run, and admins can run a job at once with "Run now". Return `{ message }` or `{ error }`: it is shown as the result of the last run. A job can run for up to an hour; then `context.signal` aborts and the run is marked as failed. A job that ignores the signal goes on, and it does not start again until it is done, so two runs never do the same work at once. **Reload** stops it, if the plugin runs in its own process.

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

| Hook               | Arguments                             | Called                                                                                                        | Time limit                                    |
| ------------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `init`             | `context`                             | When the plugin starts: at server start, and when it is enabled, reloaded or updated                          | 30 seconds, or the plugin is marked as failed |
| `shutdown`         | `context`                             | When the plugin stops: when it is disabled, reloaded, updated or uninstalled, and when the server stops       | 10 seconds, then the plugin is stopped anyway |
| `onAction`         | `context, actionName, target, data`   | When a user runs an extension. `data` holds the validated prompt values.                                      | 30 seconds, then the user gets an error       |
| `onConfigSave`     | `context, config`                     | When an admin saves the settings while the plugin runs. `config` holds the validated settings, not yet saved. | 30 seconds, then the settings are not saved   |
| `onPanel`          | `context, extensionName, target`      | When the item page shows a panel extension                                                                    | 30 seconds, then no panel is shown            |
| `onJob`            | `context, jobName`                    | On the schedule of a job, or when an admin runs it                                                            | 1 hour, then the run is marked as failed      |
| `onRequest`        | `context, request`                    | For requests to the plugin's API routes                                                                       | 30 seconds, then the response is `504`        |
| `onMetadataSearch` | `context, providerName, query`        | When a user searches with one of the plugin's metadata providers                                              | The server's metadata provider timeout        |
| `onUserConfigSave` | `context, values`                     | When a user saves their settings while the plugin runs                                                        | 30 seconds, then the settings are not saved   |
| `onPage`           | `context, pageName, request`          | When a user opens one of the plugin's [pages](#pages), and before each action on it                           | 30 seconds, then the page shows an error      |
| `onPageAction`     | `context, pageName, actionName, data` | When a user submits a form or clicks a button on a page                                                       | 30 seconds, then the user gets an error       |

A plugin must export the hooks its manifest needs: `onAction` for action extensions, `onPanel` for panels, `onPage` for pages, `onJob` for jobs, `onRequest` for routes and `onMetadataSearch` for metadata providers. Otherwise it fails to start.

`onAction`, `onConfigSave`, `onJob`, `onUserConfigSave` and `onPageAction` return `{ message }` to show a message, or `{ error }` to fail. Saved settings keys that are not form fields are kept.

When a hook times out or the plugin stops, `context.signal` aborts. Pass it to `fetch` and other calls that take an `AbortSignal`, so they stop too. The plugin's own code keeps running after a time limit: the server only stops waiting for it.

When a plugin stops, its event handlers and scheduled jobs are removed for you, and the process of a plugin that runs in its own process ends. A plugin that runs inside the server must stop its own timers and close its connections in `shutdown`, or they keep running in the server after the plugin was disabled or updated. That also goes for hooks it added to the models in `internals.Database`, listeners on `internals.SocketAuthority` and servers it started. So for these plugins **Disable** and **Uninstall** only stop what `shutdown` stops; restart the server to be sure. What such leftover code stores with `context.storage` or `userStorage` is not saved, and the server logs a warning, so an old version cannot replace what the new one stored.

An `init` that fails or takes too long is not undone either: `shutdown` is not called, and in a plugin that runs inside the server, timers and hooks that `init` already set up keep running. Do what can fail first, and set up timers last.

If a hook or an event handler throws, the error is logged and the plugin keeps running. Errors from code that runs outside hooks and event handlers, such as a timer or a promise you do not await, are not caught for you. Catch them yourself: an unhandled promise rejection ends the plugin's process, which is [restarted](#crashes). In a plugin that runs inside the server, **it stops the server.**

Hooks of plugins that run in their own process get and return plain JSON: values are copied between the processes, so dates become strings and functions are left out.

### Plugin API (version 1)

Plugins with `"apiVersion": 1` in their manifest get this `context` in every hook. It only changes with a new API version, except `internals`. Functions that read or write the database return promises.

| Property                                                                  | Description                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiVersion`                                                              | `1`                                                                                                                                                                                                                                     |
| `plugin`                                                                  | `{ id, name, version, path, isDev, dataPath }`. `dataPath` is the plugin's [data folder](#the-plugin-process).                                                                                                                          |
| `log.debug()`, `info()`, `warn()`, `error()`                              | Write to the server log, prefixed with the plugin name                                                                                                                                                                                  |
| `events.on(name, handler)`                                                | Run `handler(payload)` after a [server event](#server-events) in `permissions.events`. Returns a function that removes the handler. Only while the plugin starts or runs.                                                               |
| `events.names`                                                            | The names of all server events                                                                                                                                                                                                          |
| `storage.get(key)`                                                        | A copy of the stored value, or `undefined`                                                                                                                                                                                              |
| `storage.set(key, value)`                                                 | Store a JSON value (string, number, boolean, null, array or object). Returns a promise. `undefined` deletes the key.                                                                                                                    |
| `storage.update(key, fn)`                                                 | Store what `fn(value)` returns, where `value` is the stored value, with no other write in between. `fn` cannot be async. Use it when the new value depends on the old one.                                                              |
| `storage.delete(key)`, `storage.getAll()`                                 | Delete a key; get a copy of all stored values                                                                                                                                                                                           |
| `getConfig()`                                                             | A copy of the saved settings, passwords included                                                                                                                                                                                        |
| `libraryItems.get(id)`, `libraryItems.get(id, { userId })`                | The library item as the API returns it, or `null`. Needs the `libraryItems` permission. With `userId`, `null` too for an item that user cannot access: see [what users can see](#what-users-can-see-and-do).                            |
| `users.get(id)`                                                           | `{ id, username, type, isActive }`, or `null`. Needs the `users` permission.                                                                                                                                                            |
| `users.getConfig(userId)`                                                 | The user's [settings](#settings-for-each-user) for the plugin, with defaults, or `null` for an unknown user                                                                                                                             |
| `users.listWithConfig()`                                                  | `[{ user: { id, username, type }, config }]` for the active users who saved settings for the plugin                                                                                                                                     |
| `users.storage(userId)`                                                   | Storage for the user, with the same functions as `storage`. Throws for an unknown user.                                                                                                                                                 |
| `signal`                                                                  | In hooks: an `AbortSignal` that aborts when the hook times out or the plugin stops                                                                                                                                                      |
| `user`                                                                    | In `onAction`, `onPanel`, `onRequest`, `onUserConfigSave`, `onPage` and `onPageAction`: `{ id, username, type, permissions }` of the user. `permissions` is `{ update, delete, download, upload }`, what the user can do on the server. |
| `userConfig`, `userStorage`                                               | With `user`: that user's settings for the plugin and their storage                                                                                                                                                                      |
| `libraryItem`, `episode`, `library`, `series`, `libraryItemIds`, `author` | In `onAction` and `onPanel`: what the extension is used on, see the [targets](#extensions)                                                                                                                                              |
| `internals`                                                               | Only with the `fullAccess` permission: `{ Logger, Database, SocketAuthority, TaskManager, ShareManager, RssFeedManager, PodcastManager }`. Server internals: **not** stable, they can change in any release.                            |

Storage is kept in the database with the plugin's settings, and survives updates and reinstalls. Keys are strings of 1 to 200 characters, and all stored values together can be at most 1,048,576 characters of JSON, for the plugin and for each user. Writes are saved one after another, in the order they were made. Until a write is saved, `get` returns the old value, and hooks and event handlers run at the same time. So `set('list', [...get('list'), item])` can lose items when two handlers do it at once: use `update('list', (list = []) => [...list, item])`.

#### What users can see and do

The server checks who can use an extension, a page or a route, and that the user can access the item that an extension is used on. It does not check what your plugin then does. Users can be limited to some libraries, to items with some tags, and to items that are not explicit, and `libraryItems.get(id)` finds every item. So in hooks that run for a user:

- Get items with `libraryItems.get(id, { userId: context.user.id })` when the id comes from the user or you show the item to them, for example in a route with `"access": "user"`. Such a route is open to every account, guests included.
- Check `context.user.permissions` before you change, delete or send a file for them. Without the check, a user who cannot edit items could do it through your plugin.

#### Server events

A plugin gets the events it lists in `permissions.events`. Event handlers run after the change has been saved, never during the request that made it, so a slow handler does not slow down the server. Each plugin gets its own copy of the payload. Handlers can be async.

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

## Tools for plugin authors

Everything here is in [`docs/plugins`](.) and needs only Node.js. None of it is needed to run a plugin.

### Create a plugin

```sh
node docs/plugins/create-plugin.js my-plugin --name "My Plugin"
```

This copies the [starter plugin](starter-plugin) to `my-plugin`, gives it a new `id` and the name, and copies the SDK files below into `my-plugin/sdk`, so the plugin does not depend on this repository. Then:

```sh
cd my-plugin
node --test               # run the plugin's tests
```

To try it on a server, put the folder in a [development plugins folder](#development-plugins-folder), or start the server with `ALLOW_PLUGINS=1 DEV_PLUGINS_PATH=/path/to/folder-with-plugins`. The server reloads the plugin when you save a file.

### Sign a plugin

[`sign-plugin.js`](sign-plugin.js) creates a signing key, and signs and checks plugin folders:

```sh
node docs/plugins/sign-plugin.js keygen --out ~/keys/abs-plugins.pem   # once
node docs/plugins/sign-plugin.js sign my-plugin --key ~/keys/abs-plugins.pem
node docs/plugins/sign-plugin.js verify my-plugin
```

`keygen` writes the private key, readable only by you (on Windows, the file gets the permissions of its folder), and prints the public key and its key id. Keep the private key secret, outside the plugin folder and out of version control. Publish the public key, for example in the plugin's README and as `publicKey` in your [repository index](#repository-index), so people can add it to their trusted keys.

`sign` writes `signature.json`. Sign the folder after the last change to its files, including `manifest.json`, then zip it. The signature covers:

```text
audiobookshelf-plugin-signature
format: 1
id: <the manifest id, lowercase>
version: <the manifest version>
files: <hash of the plugin files>
```

The hash of the plugin files is the sha256 of one line per file, `<path>\0<sha256 of the file>\n`, for every file except `signature.json` at the top, sorted by path. Paths are relative to the plugin folder and use `/`; symlinks are followed and `.git` folders are skipped. (A plugin that runs in its own process cannot have symlinks that lead out of its folder, except in the development plugins folder.) `signature.json` is `{ "version": 1, "publicKey": "<base64>", "signature": "<base64>" }`: the raw 32-byte Ed25519 public key and the Ed25519 signature.

Signing with a new key: plugins installed with the old key refuse updates signed with the new one, unless their server trusts the new key. Sign the last release with the old key, and ask people to add the new key to their trusted keys, or keep signing with the old key.

### Types

[`sdk/audiobookshelf-plugin.d.ts`](sdk/audiobookshelf-plugin.d.ts) describes the manifest, the `context`, every hook, server events and their payloads, and what hooks can return, such as page blocks and panels. Editors that understand TypeScript, like VS Code, use it in JavaScript files too:

```js
// @ts-check
/** @typedef {import('./sdk/audiobookshelf-plugin').PluginHooks} Hooks */

/** @type {Hooks['onAction']} */
module.exports.onAction = async (context, extensionName, target, data) => {
  // context, its properties and the return value are checked and completed by the editor
}
```

The starter plugin is set up for this, and `npm run typecheck` checks the whole plugin after `npm install --save-dev typescript @types/node`.

### Manifest schema

[`sdk/manifest.schema.json`](sdk/manifest.schema.json) is a JSON schema for `manifest.json`. Add `"$schema": "./sdk/manifest.schema.json"` to the manifest, and editors check it and complete it as you type. The server ignores `$schema`. The server checks more than the schema can, such as the hooks the manifest needs, so a manifest the schema accepts can still be refused: the reason is on the Plugins page.

### Test kit

[`sdk/plugin-test-kit.js`](sdk/plugin-test-kit.js) runs a plugin's hooks with a `context` like the one the server passes, without a server. It has no dependencies and works with any test runner, such as `node --test`.

```js
const { createPluginTester } = require('./sdk/plugin-test-kit')

const tester = createPluginTester(pluginFolder, {
  config: { greeting: 'Hi' }, // saved settings; defaults come from the form fields
  users: [{ id: 'u1', username: 'alice', type: 'user', config: { shareFinished: true } }],
  libraryItems: [{ id: 'li1', mediaType: 'book', media: { metadata: { title: 'Dune' } } }]
})
await tester.start() // runs init
const result = await tester.run('onAction', { user: { id: 'u1', username: 'alice', type: 'user' } }, 'sayHello', 'item.detail.actions', {})
await tester.emit('mediaProgress.finished', { userId: 'u1', libraryItemId: 'li1' })
await tester.stop() // runs shutdown
```

| Function or property                                 | Description                                                                                                                                   |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `run(hook, props, ...args)`                          | Runs a hook with a `context` that has `props`, such as `user` or `libraryItem`, and returns what it returned                                  |
| `emit(event, payload)`                               | Runs the plugin's handlers for a server event. Returns `{ handlers, errors }`: errors are logged, as the server does.                         |
| `saveConfig(values)`, `saveUserConfig(user, values)` | Runs `onConfigSave` or `onUserConfigSave`, then saves the values                                                                              |
| `config`, `storage`, `getUserStorage(id)`            | Copies of the saved settings, the plugin's storage and a user's storage                                                                       |
| `logs`                                               | What the plugin logged: `[{ level, message }]`                                                                                                |
| `handlerCount(event)`                                | The number of handlers the plugin added for an event                                                                                          |
| `loadPlugin(folder)`                                 | Reads and checks the manifest, and loads `index.js`: its top-level code runs, but no hooks. Do not use it to check a plugin you do not trust. |

Like the server, the kit copies values as JSON between the test and the plugin, checks the plugin's [permissions](#isolation-and-permissions), applies the storage limits, and aborts `context.signal` when a hook takes longer than `timeoutMs` (30 seconds). It does not check form values, what `onPage`, `onPanel`, `onRequest` and `onMetadataSearch` return, or network access: the server does, and logs what it rejects in the [plugin's log](#plugin-logs).

## HTTP API

All routes return `404` when plugins are off.

| Route | Access | Description |
| --- | --- | --- |
| `GET /api/plugins` | admin | Every plugin folder found, with status, errors, manifest, `permissions`, settings, `runsInOwnProcess` and `pid`, its `signature` (`status`: `unsigned`, `valid` or `invalid`, with `publicKey`, `keyId` and `error`) and `signingKey`, the key the approved version was signed with. Passwords are left out: `secretsSet` lists the password fields that have a value. Also `pluginsPath`, `devPluginsPath`, `loadError`, the server `events`, and `hasPermissionModel`. |
| `GET /api/plugins/:id` | admin | One plugin, with its `jobs` (schedule, `isRunning`, `lastRun`) and its `metadataProviders` |
| `POST /api/plugins/:id/config` | admin | Body `{ "config": { ... } }`. Validates the settings, calls `onConfigSave` if the plugin runs, and saves them. An empty password keeps the saved one, `null` removes it. |
| `POST /api/plugins/:id/enable` | root | Body `{ "hash": "..." }`, the `hash` from `GET /api/plugins`, needed when the plugin needs approval. Approves and starts the plugin. `409` if the files changed. |
| `POST /api/plugins/:id/disable` | root | Stops the plugin until it is enabled again |
| `POST /api/plugins/:id/reload` | root | Stops the plugin, reads its files again, and starts it if it is enabled and approved |
| `DELETE /api/plugins/:id?deleteData=1` | root | Stops the plugin and deletes its folder. With `deleteData=1`, also its settings and storage, and those of every user. |
| `POST /api/plugins/reload` | root | Stops all plugins, reads the plugins folders again and starts the enabled ones |
| `POST /api/plugins/:id/jobs/:jobName/run` | admin | Runs a job now. `202` with `{ job }`. `409` if the job is already running or the plugin does not run. |
| `POST /api/plugins/:id/action` | users | Body `{ "extension": "name", "entityId": "...", "data": { ... } }`. `entityId` is the id of the library item, episode, library, series or author, depending on the target. Runs `onAction`. |
| `GET /api/plugins/:id/panels/:extension?entityId=…` | users | Runs `onPanel` for a panel extension and returns `{ panel }`. `panel` is `null` when there is nothing to show. |
| `GET /api/plugins/:id/pages/:page?lang=de` | the page | Runs `onPage` and returns `{ plugin, page, content }`. `content` holds the checked `title` and `blocks`. For an [HTML page](#html-pages), `content.blocks` is one `{ type: 'frame', url }` block instead, and `onPage` is not called. |
| `GET /plugin-frames/:id/:token/*` | the link | Not under `/api`: a file of an [HTML page](#html-pages), with the link from the `frame` block. No session needed. Sent with a `sandbox` Content-Security-Policy. |
| `POST /api/plugins/:id/pages/:page/action` | the page | Body `{ "action": "name", "rowId": "...", "values": { ... }, "lang": "de" }`. Runs `onPageAction` if the action is on the page, and returns `{ message }`. `404` if it is not, `400` for invalid values or an `{ error }`. |
| `GET /api/plugins/extensions?lang=de` | users | `{ plugins, capabilities }`: the extensions the user can use, grouped by plugin, and [what clients can be sent](#for-app-developers). With `lang`, `strings` holds each plugin's translations for that language. |
| `GET /api/plugins/:id/logs?after=…` | admin | `{ entries }`: the plugin's [recent log lines](#plugin-logs), oldest first, each `{ id, timestamp, level, source, message }`. `source` is `plugin` or `server`. With `after`, only lines with a higher `id`. |
| `DELETE /api/plugins/:id/logs` | admin | Clears the plugin's recent log lines. The server log keeps them. |
| `GET /api/plugins/user-settings` | users | The running plugins with `userConfig`, with the user's settings. Passwords are left out. |
| `POST /api/plugins/:id/user-config` | users | Body `{ "config": { ... } }`. Validates the user's settings, calls `onUserConfigSave`, and saves them. |
| `/api/plugins/:id/routes/...` | the route | The plugin's [API routes](#api-routes) |
| `GET /api/plugins/repositories` | admin | The plugin repositories |
| `POST /api/plugins/repositories` | root | Body `{ "url": "..." }`. Downloads the index and adds the repository if the index is valid. |
| `DELETE /api/plugins/repositories/:id` | root | Removes a repository. Its plugins stay installed. |
| `GET /api/plugins/catalog?refresh=1` | admin | The plugins in all repositories, with what can be installed and the `signingKey` the repository lists. `refresh=1` downloads the indexes again. |
| `GET /api/plugins/signing` | admin | `{ requireSignatures, trustedKeys }`. Each trusted key has `publicKey`, `keyId`, `name` and `addedAt`. |
| `PATCH /api/plugins/signing` | root | Body `{ "requireSignatures": true }` |
| `POST /api/plugins/signing/keys` | root | Body `{ "publicKey": "<base64>", "name": "..." }`. Adds a trusted key. |
| `DELETE /api/plugins/signing/keys/:keyId` | root | Removes a trusted key. `keyId` is the key id without spaces. |
| `POST /api/plugins/install/url` | root | Body `{ "url": "https://..." }`. Downloads a plugin zip and checks it without installing it. Returns `{ staged }`: its `id`, the plugin's `pluginId`, `name`, `version`, `permissions` and `configFormFields`, its `origin`, `isInsecure` for http links, `sha256`, its `signature`, `signatureRefusal` when the signing rules would refuse it, `warnings` (sentences to show before replacing the installed version), the `installed` version if there is one, and `expiresAt`. |
| `POST /api/plugins/install/upload` | root | Multipart form with one zip in the `file` field. Checks the plugin without installing it and returns `{ staged }`, like `install/url`. `413` if the file is too big. |
| `POST /api/plugins/install/staged/:id` | root | Body `{ "permissions": { ... } }`. Installs or updates a plugin from `install/url` or `install/upload`, like `POST /api/plugins/install`. `404` if it was not found or expired. |
| `DELETE /api/plugins/install/staged/:id` | root | Removes a checked plugin without installing it |
| `POST /api/plugins/install` | root | Body `{ "repositoryId": "...", "pluginId": "...", "version": "1.0.0", "permissions": { ... } }`. Installs or updates a plugin. Without `version`, installs the newest version that works with this server. `permissions` are the permissions the root user was shown: a plugin that needs more is installed with `needsApproval: true`. |

When plugins are enabled, the login and `POST /api/authorize` responses include `plugins`: each running plugin's `id`, `name`, `version`, `hasUserConfig`, and the `extensions` and `pages` the user can use. They also include `pluginCapabilities`, see [For app developers](#for-app-developers). Plugin settings are never sent to non-admin users.

When plugins start, stop or change, the server sends the socket event `plugins_updated`, without data, to all clients. Clients then load `GET /api/plugins/extensions` again. When a job starts or finishes, admins get the socket event `plugin_job_updated` with `{ pluginId, job }`. After an admin's client sends the socket event `plugin_log_listen` with a plugin id, it gets the socket event `plugin_log` with `{ pluginId, entry }` for each new log line of that plugin, until it sends `plugin_log_unlisten` with the id.

## For app developers

Plugins can add actions, panels, pages and settings that apps show. The web client shows all of them. Other apps, such as the mobile apps, can add support for them one at a time. The login response and `GET /api/plugins/extensions` include what this server can send, so an app can tell what it is missing:

```json
{
  "version": 1,
  "extensionTargets": ["item.detail.actions", "item.detail.panel", "..."],
  "panelTargets": ["item.detail.panel"],
  "pageBlockTypes": ["heading", "text", "stats", "table", "links", "form", "buttons"],
  "formFieldTypes": ["text", "textarea", "password", "number", "checkbox", "select", "..."]
}
```

- `version` changes only when the format of extensions, panels or pages changes so that apps written for the old format cannot show them. Show no plugin content when it is higher than the version your app knows.
- New extension targets, page block types and form field types can be added without a new `version`. Skip extensions whose `target` you do not know. Skip page blocks whose `type` you do not know.
- Do not show a prompt, a settings form or a page form that has a form field whose `type` you do not know: the server refuses values that are missing for required fields. Instead, open the page in the web client, or say that the web client is needed.
- Every plugin page can be opened in the web client at `/plugins/{pluginId}/{pageName}`, below the server's address and base path. An app can open it there instead of showing it itself.
- Run actions with `POST /api/plugins/:id/action` and load panels and pages with the routes above. The server checks access, so an app does not need to.

The [app guide](apps.md) explains each step, with examples. [`app-client/pluginAppClient.js`](app-client/pluginAppClient.js) is a reference client with no dependencies that apps can copy, and the guide describes what the mobile app would show with it.

## Not done yet

- Stronger isolation. The permission model and the network limits catch mistakes, but they do not stop a plugin written to get around them, and they are missing in `pkg` builds. Running plugins in containers, or with operating system sandboxes, would.
- Plugin pages and user settings in the mobile apps. The [mobile app change](apps.md#mobile-app) shows actions and panels; pages open in the web client.
- Revoking a signing key. An author whose key was stolen cannot mark it as revoked; servers that trust it keep accepting it until the root user removes it.
