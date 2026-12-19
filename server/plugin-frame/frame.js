/* global window, document, ResizeObserver -- runs in the browser, in plugin pages */
/*
 * The Audiobookshelf plugin frame script. A plugin's HTML page loads it with <script src="_abs/frame.js"></script>.
 *
 * Plugin pages run in a sandboxed frame: they cannot reach the server or other sites themselves, and cannot see
 * the user's session. This script asks the web app, which shows the frame, to do things for the page:
 *
 *   const context = await abs.ready                 // { pluginId, page, language, user: { id, username, type } }
 *   const reports = await abs.get('/reports')        // calls GET /api/plugins/{plugin id}/routes/reports as the user
 *   await abs.post('/reports/123/resolve', { note }) // POST, PUT, PATCH and DELETE work the same way
 *   abs.toast('Saved', 'success')                    // 'info', 'success', 'warning' or 'error'
 *   abs.navigate('/item/' + libraryItemId)           // opens a page of the web app
 *   abs.openLink('https://example.com')              // opens a link in a new tab, after the user confirms
 *   abs.onContextChange((context) => { ... })        // the user changed the language
 *
 * Requests can only reach the plugin's own API routes. The frame's height follows its content.
 */
;(function () {
  'use strict'
  if (window.abs) return

  var nextId = 1
  var pending = {}
  var contextListeners = []
  /** @type {MessagePort|null} the web app's channel, sent after it checked that this is a file of the plugin */
  var port = null
  var queue = []
  var resolveReady
  var ready = new Promise(function (resolve) {
    resolveReady = resolve
  })

  function send(message) {
    message.absFrame = 1
    if (port) port.postMessage(message)
    else queue.push(message)
  }

  function onPortMessage(event) {
    var data = event.data
    if (!data || data.absHost !== 1) return
    if (data.type === 'context') {
      setContext(data.context)
    } else if (data.type === 'response' && pending[data.id]) {
      var request = pending[data.id]
      delete pending[data.id]
      if (data.ok) {
        request.resolve(data.body)
      } else {
        var error = new Error(data.error || 'Request failed')
        error.status = data.status || 0
        error.body = data.body
        request.reject(error)
      }
    }
  }

  function setContext(context) {
    api.context = context
    resolveReady(context)
    contextListeners.forEach(function (listener) {
      try {
        listener(context)
      } catch (error) {
        console.error(error)
      }
    })
  }

  window.addEventListener('message', function (event) {
    // Only the web app that shows this frame can send to it, and only once
    if (port || event.source !== window.parent) return
    var data = event.data
    if (!data || data.absHost !== 1 || data.type !== 'init' || !event.ports || !event.ports[0]) return
    port = event.ports[0]
    port.onmessage = onPortMessage
    setContext(data.context)
    queue.splice(0).forEach(send)
  })

  function request(method, path, body) {
    return new Promise(function (resolve, reject) {
      var id = nextId++
      pending[id] = { resolve: resolve, reject: reject }
      send({ type: 'request', id: id, method: method, path: path, body: body === undefined ? null : body })
    })
  }

  var lastHeight = 0
  function resize() {
    // The content's height, not the frame's: scrollHeight would never let the frame shrink
    var height = Math.ceil(document.documentElement.getBoundingClientRect().height)
    if (height === lastHeight) return
    lastHeight = height
    send({ type: 'resize', height: height })
  }

  var api = {
    ready: ready,
    context: null,
    request: request,
    get: function (path) {
      return request('GET', path)
    },
    post: function (path, body) {
      return request('POST', path, body)
    },
    put: function (path, body) {
      return request('PUT', path, body)
    },
    patch: function (path, body) {
      return request('PATCH', path, body)
    },
    delete: function (path) {
      return request('DELETE', path)
    },
    toast: function (message, type) {
      send({ type: 'toast', message: String(message), kind: type || 'info' })
    },
    navigate: function (path) {
      send({ type: 'navigate', path: String(path) })
    },
    openLink: function (url) {
      send({ type: 'openLink', url: String(url) })
    },
    resize: resize,
    onContextChange: function (listener) {
      contextListeners.push(listener)
    }
  }
  window.abs = api

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(resize).observe(document.documentElement)
  }
  window.addEventListener('load', resize)
  // The URL holds the page's signed token: the web app only talks to documents at the plugin's own URL
  window.parent.postMessage({ absFrame: 1, type: 'ready', href: window.location.href }, '*')
})()
