import LogViewer from '@/components/plugins/LogViewer.vue'
import Dropdown from '@/components/ui/Dropdown.vue'
import Btn from '@/components/ui/Btn.vue'
import Strings from '@/strings/en-us.json'

describe('<PluginsLogViewer />', () => {
  const PLUGIN_ID = 'e6205690-916c-4add-9a2b-2548266996ef'
  const entry = (id, level, message, source = 'plugin') => ({ id, timestamp: new Date(2026, 0, 2, 13, 4, id).toISOString(), level, source, message })
  const loaded = [entry(1, 'debug', 'Checking the queue'), entry(2, 'info', 'Started plugin "Example" v1.0.0', 'server'), entry(3, 'warn', 'Webhook answered 500'), entry(4, 'error', 'Gave up after 3 tries')]

  const stubs = {
    'ui-dropdown': Dropdown,
    'ui-btn': Btn
  }

  /**
   * Mount the log viewer in a root that has a socket, like the app's root
   *
   * @param {Object} [options]
   * @param {Object[]} [options.entries] lines the API returns
   */
  function mountViewer({ entries = loaded } = {}) {
    const handlers = {}
    const socket = {
      on: cy
        .spy((event, handler) => {
          handlers[event] = handler
        })
        .as('socketOn'),
      off: cy.spy().as('socketOff'),
      emit: cy.spy().as('socketEmit')
    }
    const get = cy.stub().as('get').resolves({ entries, maxEntries: 500 })
    const del = cy.stub().as('delete').resolves()
    const mocks = {
      $axios: { $get: get, $delete: del },
      $getString: (key, subs = []) => Strings[key].replace(/{(\d+)}/g, (match, index) => subs[index]),
      $eventBus: { $on: cy.spy().as('busOn'), $off: cy.spy().as('busOff') },
      $toast: { success: cy.spy().as('toastSuccess'), error: cy.spy().as('toastError') },
      $copyToClipboard: cy.stub().as('copy').resolves(true)
    }
    // The app keeps its socket on the root instance
    const Root = {
      beforeCreate() {
        this.$root.socket = socket
      },
      render: (h) => h(LogViewer, { props: { pluginId: PLUGIN_ID } })
    }
    return cy.mount(Root, { stubs, mocks }).then(({ wrapper }) => ({ wrapper, handlers }))
  }

  const messages = () => cy.get('[data-log-level]').then(($rows) => [...$rows].map((row) => row.lastElementChild.textContent))

  it('loads the plugin log lines and listens for new ones', () => {
    mountViewer()

    cy.get('@socketEmit').should('have.been.calledWith', 'plugin_log_listen', PLUGIN_ID)
    cy.get('@socketOn').should('have.been.calledWith', 'plugin_log')
    cy.get('@get').should('have.been.calledOnceWith', `/api/plugins/${PLUGIN_ID}/logs`, { params: {} })
    messages().should(
      'deep.equal',
      loaded.map((e) => e.message)
    )
    cy.get('[data-log-level="warn"]').should('contain.text', '13:04:03').and('contain.text', 'warn').and('have.class', 'bg-warning/10')
    // Lines the server logged about the plugin are marked
    cy.get('[data-log-level="info"]').should('contain.text', Strings.LabelPluginLogFromServer)
    cy.get('[data-log-level="debug"]').should('not.contain.text', Strings.LabelPluginLogFromServer)
    cy.contains('The last 500 lines').should('exist')
  })

  it('adds new lines of this plugin once, and ignores other plugins', () => {
    mountViewer().then(({ handlers }) => {
      handlers.plugin_log({ pluginId: PLUGIN_ID, entry: entry(5, 'info', 'Synced 2 books') })
      handlers.plugin_log({ pluginId: PLUGIN_ID, entry: entry(5, 'info', 'Synced 2 books') })
      handlers.plugin_log({ pluginId: 'other-plugin', entry: entry(6, 'info', 'Not mine') })
      handlers.plugin_log({ pluginId: PLUGIN_ID, entry: entry(3, 'warn', 'Webhook answered 500') })
    })
    messages().should('deep.equal', [...loaded.map((e) => e.message), 'Synced 2 books'])
  })

  it('shows only the lines at or above the chosen level', () => {
    mountViewer()
    messages().should('have.length', 4)

    cy.get('button[aria-haspopup="menu"]').click()
    cy.contains('li', Strings.LabelPluginLogLevelWarn).click()
    messages().should('deep.equal', ['Webhook answered 500', 'Gave up after 3 tries'])
  })

  it('copies the lines that are shown', () => {
    mountViewer()
    cy.get('button[aria-haspopup="menu"]').click()
    cy.contains('li', Strings.LabelPluginLogLevelError).click()

    cy.contains('button', Strings.ButtonCopy).click()
    cy.get('@copy').should('have.been.calledOnceWith', `${loaded[3].timestamp} ERROR Gave up after 3 tries`)
    cy.get('@toastSuccess').should('have.been.calledOnceWith', Strings.ToastPluginLogsCopied)
  })

  it('clears the lines', () => {
    mountViewer()
    messages().should('have.length', 4)

    cy.contains('button', Strings.ButtonClear).click()
    cy.get('@delete').should('have.been.calledOnceWith', `/api/plugins/${PLUGIN_ID}/logs`)
    cy.get('[data-log-level]').should('not.exist')
    cy.contains(Strings.MessageNoLogs).should('exist')
    cy.contains('button', Strings.ButtonClear).should('be.disabled')
  })

  it('stops listening when it is closed', () => {
    mountViewer({ entries: [] }).then(({ wrapper }) => {
      cy.contains(Strings.MessageNoLogs).should('exist')
      cy.then(() => wrapper.destroy())
      cy.get('@socketEmit').should('have.been.calledWith', 'plugin_log_unlisten', PLUGIN_ID)
      cy.get('@socketOff').should('have.been.calledWith', 'plugin_log')
      cy.get('@busOff').should('have.been.calledWith', 'plugins-updated')
    })
  })
})
