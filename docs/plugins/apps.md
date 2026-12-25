# Plugin support in apps

This guide is for developers of Audiobookshelf apps, such as the mobile apps. It explains how an app can show what server plugins add: actions in menus, panels on the item page, plugin pages, and the forms they use. For writing plugins, see the [plugin README](README.md).

An app does not need to support everything. It says which features it can show, skips the rest, and can send the user to the web client for anything else. Servers without plugins, or with plugins turned off, return `404` for every plugin route, so an app that supports plugins works with every server.

## The reference client

[`app-client/pluginAppClient.js`](app-client/pluginAppClient.js) does the work this guide describes. It has no dependencies and no UI, so an app can copy it and add its own screens. It:

- loads the plugins the user can use, in the user's language
- checks the format version and keeps only the extensions, page blocks and form fields the app says it can show
- translates labels, prompt messages and form fields with each plugin's strings
- runs actions and page actions, and loads panels and pages
- works out which form fields to show and which values to send, the same way the web client does

```js
const { createPluginAppClient } = require('./pluginAppClient')

const client = createPluginAppClient({
  // Sends a request with the user's token. Returns the response body. When the status is 400 or more, throws an Error
  // with the response text as message and the status as `status`.
  request: (method, path, body) => api.request(method, path, body),
  supported: {
    extensionTargets: ['item.detail.actions', 'episode.actions', 'item.detail.panel'],
    pageBlockTypes: [],
    formFieldTypes: ['text', 'textarea', 'password', 'number', 'checkbox', 'select', 'section']
  }
})

// false when plugins are off, or the server uses a newer format. Throws when the server cannot be reached: try again later.
await client.load('de')
for (const extension of client.getExtensions('item.detail.actions')) {
  // extension.label is translated. extension.canRunInApp is false when its prompt needs a field the app cannot show.
}
```

The tests in `test/server/pluginAppClient.test.js` run the client against the server's own form validation.

### Mobile app

Support in the [mobile app](https://github.com/advplyr/audiobookshelf-app) is a separate change in that repository, and is not part of the server. It uses the reference client to show plugin actions in the item and episode menus, prompts with form fields, and panels on the item page. It reloads them when the server sends `plugins_updated` and when the user changes the app's language. Actions that need a field the app cannot show offer to open the item in the web client. It does not show plugin pages or per-user plugin settings yet.

## Step by step

### 1. Load the plugins

After the user logs in, and whenever the server sends the socket event `plugins_updated`, call:

```
GET /api/plugins/extensions?lang=de
```

`lang` is the app's language code. The response holds the plugins the user can use, with only the extensions their account type is allowed to see:

```json
{
  "plugins": [
    {
      "id": "e2f0c2c8-…",
      "name": "Example plugin",
      "version": "1.2.0",
      "hasUserConfig": false,
      "strings": { "LabelReport": "Problem melden" },
      "extensions": [{ "name": "reportIssue", "target": "item.detail.actions", "label": "Report an issue", "labelKey": "LabelReport", "prompt": { "message": "…", "formFields": [] } }],
      "pages": [{ "name": "reports", "label": "Issue reports", "labelKey": null, "icon": "flag", "type": "blocks" }]
    }
  ],
  "capabilities": {
    "version": 1,
    "extensionTargets": ["item.detail.actions", "item.card.actions", "item.detail.panel", "episode.actions", "library.toolbar.actions", "series.actions", "author.actions"],
    "panelTargets": ["item.detail.panel"],
    "pageBlockTypes": ["heading", "text", "stats", "table", "links", "form", "buttons"],
    "formFieldTypes": ["text", "textarea", "password", "number", "checkbox", "select", "library", "user", "tags", "section"]
  }
}
```

The login and `POST /api/authorize` responses carry the same `plugins`, but without translations, and `pluginCapabilities`. An app can use them to show plugin content before the extra request.

### 2. Check the format version

`capabilities.version` changes only when extensions, panels or pages change in a way that older apps cannot show. If it is higher than the version the app knows (1 today), show no plugin content. New targets, block types and field types are added without a new version, so skip the ones the app does not know.

### 3. Translate

Labels, prompt messages and form field texts have a plain text and, optionally, a key: `labelKey`, `messageKey`, `descriptionKey`, `placeholderKey`, and `labelKey` on select options. If the plugin's `strings` has the key, show that text; otherwise show the plain text.

### 4. Show actions

Each extension's `target` says where it belongs, and which id the app sends as `entityId`:

| Target                    | Where                                   | `entityId`          |
| ------------------------- | --------------------------------------- | ------------------- |
| `item.detail.actions`     | The "more" menu of an item              | The library item id |
| `item.card.actions`       | The menu of a book or podcast in a list | The library item id |
| `episode.actions`         | The menu of a podcast episode           | The episode id      |
| `library.toolbar.actions` | A library's menu                        | The library id      |
| `series.actions`          | A series' menu                          | The series id       |
| `author.actions`          | An author's menu                        | The author id       |

When the user picks an action:

1. If it has a `prompt` with `formFields`, show them as a form (see [Forms](#forms)). If it has only a `message`, ask the user to confirm it. If the form has a field type the app cannot show, offer to open the item in the web client instead.
2. Send it:

   ```
   POST /api/plugins/:pluginId/action
   { "extension": "reportIssue", "entityId": "…", "data": { "reason": "audio" } }
   ```

3. Show the `message` from the response `{ "message": "Thanks, we'll look into it." }`. On an error, the response body is plain text: show it.

The server checks that the user can access the item and validates the values, so the app does not need to.

### 5. Show panels

For each extension with target `item.detail.panel`, load:

```
GET /api/plugins/:pluginId/panels/:extensionName?entityId=<library item id>
```

The response is `{ "panel": null }` when there is nothing to show, or:

```json
{
  "panel": {
    "title": "Ratings",
    "text": "Plain text. Line breaks are kept.",
    "rows": [{ "label": "Average", "value": 4.5 }],
    "links": [{ "label": "Open on example.com", "url": "https://example.com/book/1" }]
  }
}
```

Use the extension's label when there is no `title`. Everything is plain text; never show it as HTML. Row values can be up to 2000 characters, so it helps to shorten long values until the user taps them. Links are always `http` or `https`; open them in the browser.

### 6. Show pages, or open them in the web client

`pages` lists the plugin pages the user can open. An app that does not show pages itself can open them in the web client:

```
{server address}{base path}/plugins/{pluginId}/{pageName}
```

To show a page in the app, load it with `GET /api/plugins/:pluginId/pages/:pageName?lang=de`. The response's `content` has a `title` and `blocks`. Skip blocks whose `type` the app does not know; if one of them was important, offer the web client. Buttons, table row actions and forms send:

```
POST /api/plugins/:pluginId/pages/:pageName/action
{ "action": "resolve", "rowId": "…", "values": { … }, "lang": "de" }
```

The response is `{ "message" }`. Load the page again afterwards: the action may have changed it. The [Pages](README.md#pages) section of the README describes each block type.

Pages with `"type": "html"` are the plugin's own [HTML pages](README.md#html-pages). Their content is a single `{ "type": "frame", "url": "/plugin-frames/…" }` block: the URL, below the server's address, is the page's file, signed for the user for 12 hours. Showing it needs a web view that runs the page in a sandbox and answers its messages, so most apps should open these pages in the web client instead. A client that shows them itself has to:

- Show the page in an `<iframe>` with `sandbox="allow-scripts allow-forms"`, and never add `allow-same-origin`.
- Stop the frame from going anywhere else. The page can navigate its own frame, and only the policy of the document around it can block that: send that document with the `Content-Security-Policy` header `frame-src 'self'`, as the server does for the web client, or list only the server's address. Also remove the frame when it fires a second `load` event.
- Only answer its own frame: check that `event.source` is the `contentWindow` of the iframe. `event.origin` is `"null"` for every sandboxed page, and the `href` in the `ready` message is only what the page says about itself, so neither proves anything.
- Send the `init` message, with a `MessagePort`, once: after the first `load`.
- Make the URL of a `request` message from `/api/plugins/{plugin id}/routes/` and the path in the message. Resolve `..`, also when written as `%2e%2e`, and refuse a path that ends up outside that prefix. Send it as the user, and send back only the status and the body.
- Only follow `navigate` to the pages of the app that plugins may open, and ask the user before opening an `openLink` address, which must be `http` or `https`.

## Forms

Prompts, page forms and settings use the same form fields, described in [Form fields](README.md#form-fields). An app that shows a form should:

- start with each field's `default`, or an empty value (`false` for checkboxes, `[]` for tags and fields with `multiple`, `''` for text)
- hide fields whose `showIf` does not match: a field with `showIf: { field, equals }` is shown when that field is shown and its value is one of `equals`. A `section` with `showIf` hides every field up to the next section.
- send only the values of the fields that are shown. The server ignores hidden fields and checks the rest.
- send numbers as numbers
- not show a form with a field type it does not know: the server refuses missing values for required fields

`getFormDefaults`, `getShownFields` and `getValuesToSend` in the reference client do this.

## Socket events

| Event             | Data | What to do                                                                      |
| ----------------- | ---- | ------------------------------------------------------------------------------- |
| `plugins_updated` | none | A plugin started, stopped or changed. Load `GET /api/plugins/extensions` again. |

## Errors

Plugin routes answer errors with a status of 400 or more and a plain-text body, such as `Plugin action failed`. Show the text. `404` on `GET /api/plugins/extensions` means plugins are off on that server: show no plugin content.
