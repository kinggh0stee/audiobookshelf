import PageFrame from '@/components/plugins/PageFrame.vue'
import Strings from '@/strings/en-us.json'

describe('<PluginsPageFrame />', () => {
  const pluginId = '0b9c1f8e-8d1a-4f43-9a0e-3c7e1c0f1a11'
  const token = 'tok.en'
  const url = `/plugin-frames/${pluginId}/${token}/report-chart.html`
  const routesPath = `/api/plugins/${pluginId}/routes`

  function mountFrame({ axiosRequest } = {}) {
    const mocks = {
      $config: { routerBasePath: '' },
      $store: { state: { user: { user: { id: 'u1', username: 'root', type: 'root', token: 'secret' } } }, commit: cy.spy().as('commit') },
      $languageCodes: { current: 'en-us' },
      $axios: { request: axiosRequest || cy.stub().resolves({ status: 200, data: { reports: [] } }) },
      $toast: { info: cy.spy().as('toastInfo'), success: cy.spy().as('toastSuccess'), warning: cy.spy(), error: cy.spy().as('toastError') },
      $router: { push: cy.spy().as('push') },
      $getString: (key, subs = []) => Strings[key].replace(/{(\d+)}/g, (match, index) => subs[index])
    }
    return cy.mount(PageFrame, { propsData: { url, pluginId, pageName: 'reportChart', title: 'Chart' }, mocks }).then(({ wrapper }) => ({ vm: wrapper.vm, mocks }))
  }

  /** Stands in for the frame's window, and connects a port the way the frame's ready message does */
  function connect(vm, href = `${window.location.origin}${url}`) {
    const frameWindow = { postMessage: cy.spy() }
    vm.$refs.frame = { contentWindow: frameWindow }
    vm.onWindowMessage({ source: frameWindow, data: { absFrame: 1, type: 'ready', href } })
    if (!frameWindow.postMessage.called) return { frameWindow, port: null }
    const [message, , transfer] = frameWindow.postMessage.firstCall.args
    return { frameWindow, message, port: transfer[0] }
  }

  /** Sends a message from the frame's side of the port and resolves with the next reply */
  function send(port, message) {
    return new Cypress.Promise((resolve) => {
      port.onmessage = (event) => resolve(event.data)
      port.postMessage({ absFrame: 1, ...message })
    })
  }

  it('sandboxes the iframe and does not send the referrer', () => {
    mountFrame()
    cy.get('iframe[data-plugin-frame]').should('have.attr', 'sandbox', 'allow-scripts allow-forms').and('have.attr', 'referrerpolicy', 'no-referrer').and('have.attr', 'src', url)
  })

  it('gives a port and the page context, without the login token, to the plugin page', () => {
    mountFrame().then(({ vm }) => {
      const { message, port } = connect(vm)
      expect(port).to.be.instanceOf(MessagePort)
      expect(message).to.deep.equal({ absHost: 1, type: 'init', context: { pluginId, page: 'reportChart', language: 'en-us', user: { id: 'u1', username: 'root', type: 'root' } } })
      expect(JSON.stringify(message)).not.to.include('secret')
    })
  })

  it('ignores messages from other windows and documents that are not at the signed URL', () => {
    mountFrame().then(({ vm }) => {
      const frameWindow = { postMessage: cy.spy() }
      vm.$refs.frame = { contentWindow: frameWindow }
      const ready = (href) => ({ absFrame: 1, type: 'ready', href })
      vm.onWindowMessage({ source: window, data: ready(`${window.location.origin}${url}`) })
      vm.onWindowMessage({ source: frameWindow, data: ready('https://evil.example/report-chart.html') })
      vm.onWindowMessage({ source: frameWindow, data: ready(`${window.location.origin}/plugin-frames/${pluginId}/other-token/report-chart.html`) })
      vm.onWindowMessage({ source: frameWindow, data: ready(`${window.location.origin}/plugin-frames/${pluginId}/tok`) })
      vm.onWindowMessage({ source: frameWindow, data: ready(null) })
      vm.onWindowMessage({ source: frameWindow, data: { type: 'ready', href: `${window.location.origin}${url}` } })
      expect(frameWindow.postMessage).not.to.have.been.called
      expect(vm.port).to.equal(null)
    })
  })

  it('only lets the page call its own plugin routes', () => {
    mountFrame().then(({ vm }) => {
      expect(vm.getRoutePath('/reports')).to.equal(`${routesPath}/reports`)
      expect(vm.getRoutePath('/reports/1?full=1')).to.equal(`${routesPath}/reports/1?full=1`)
      expect(vm.getRoutePath('/')).to.equal(`${routesPath}/`)
      for (const path of ['/../../me', '/%2e%2e/%2e%2e/me', '/a/../../../me', '//evil.example/x', '/\\evil', 'https://evil.example/', 'reports', '', null, 42, '/' + 'a'.repeat(2000)]) {
        expect(vm.getRoutePath(path), String(path)).to.equal(null)
      }
    })
  })

  it('calls plugin routes through the port and passes errors back', () => {
    const axiosRequest = cy.stub()
    axiosRequest.onFirstCall().resolves({ status: 200, data: { reports: [1] } })
    axiosRequest.onSecondCall().rejects({ response: { status: 404, data: 'Plugin route not found' } })
    mountFrame({ axiosRequest }).then(({ vm }) => {
      const { port } = connect(vm)
      cy.wrap(send(port, { type: 'request', id: 1, method: 'get', path: '/reports' })).should('deep.equal', { absHost: 1, type: 'response', id: 1, ok: true, status: 200, body: { reports: [1] } })
      cy.wrap(null).then(() => {
        expect(axiosRequest.firstCall.args[0]).to.deep.equal({ method: 'GET', url: `${routesPath}/reports`, data: undefined })
      })
      cy.wrap(null)
        .then(() => send(port, { type: 'request', id: 2, method: 'DELETE', path: '/reports/9' }))
        .should('deep.include', { id: 2, ok: false, status: 404, error: 'Plugin route not found' })
      cy.wrap(null)
        .then(() => send(port, { type: 'request', id: 3, method: 'GET', path: '/../../../me' }))
        .should('deep.include', { id: 3, ok: false, status: 400 })
      cy.wrap(null)
        .then(() => send(port, { type: 'request', id: 4, method: 'OPTIONS', path: '/reports' }))
        .should('deep.include', { id: 4, ok: false, status: 400 })
      cy.wrap(null)
        .then(() => send(port, { type: 'request', id: 5, method: 'POST', path: '/reports', body: 'x'.repeat(1024 * 1024 + 1) }))
        .should('deep.include', { id: 5, ok: false, status: 400 })
      cy.wrap(null).then(() => expect(axiosRequest).to.have.been.calledTwice)
    })
  })

  it('stops answering on an old port once a new page document connects', () => {
    mountFrame().then(({ vm, mocks }) => {
      const first = connect(vm)
      const second = connect(vm)
      expect(vm.port).not.to.equal(null)
      first.port.postMessage({ absFrame: 1, type: 'request', id: 1, method: 'GET', path: '/reports' })
      cy.wait(100).then(() => expect(mocks.$axios.request).not.to.have.been.called)
      cy.wrap(null)
        .then(() => send(second.port, { type: 'request', id: 2, method: 'GET', path: '/reports' }))
        .should('deep.include', { id: 2, ok: true })
    })
  })

  it('opens only web app pages', () => {
    mountFrame().then(({ vm }) => {
      vm.handleNavigate({ path: '/item/li_1' })
      vm.handleNavigate({ path: '/plugins/abc/reports' })
      for (const path of ['/config/users', '/login', '//evil.example', 'https://evil.example', '/item/../config', '/item//x', '/item/<b>', null]) {
        vm.handleNavigate({ path })
      }
      cy.get('@push').should('have.been.calledTwice')
      cy.get('@push').should('have.been.calledWith', '/item/li_1')
      cy.get('@push').should('have.been.calledWith', '/plugins/abc/reports')
    })
  })

  it('asks before opening a link, and opens only http and https links', () => {
    mountFrame().then(({ vm }) => {
      cy.stub(window, 'open').as('open')
      vm.handleOpenLink({ url: 'javascript:alert(1)' })
      vm.handleOpenLink({ url: 'data:text/html,hi' })
      vm.handleOpenLink({ url: 'not a url' })
      cy.get('@commit').should('not.have.been.called')
      cy.wrap(null).then(() => vm.handleOpenLink({ url: 'https://example.com/a' }))
      cy.get('@commit').should('have.been.calledOnce')
      cy.get('@commit').then((commit) => {
        const [mutation, prompt] = commit.firstCall.args
        expect(mutation).to.equal('globals/setConfirmPrompt')
        expect(prompt.message).to.equal('This plugin page wants to open https://example.com/a in a new tab. Open it?')
        prompt.callback(false)
        cy.get('@open').should('not.have.been.called')
        cy.wrap(null).then(() => prompt.callback(true))
        cy.get('@open').should('have.been.calledOnceWith', 'https://example.com/a', '_blank', 'noopener,noreferrer')
      })
    })
  })

  it('limits toasts and frame heights', () => {
    mountFrame().then(({ vm }) => {
      vm.handleToast({ message: 'Resolved', kind: 'success' })
      vm.handleToast({ message: 'Too soon', kind: 'success' })
      cy.get('@toastSuccess').should('have.been.calledOnceWith', 'Resolved')
      cy.wait(550).then(() => vm.handleToast({ message: 'x'.repeat(400), kind: 'unknown' }))
      cy.get('@toastInfo').should('have.been.calledOnceWith', 'x'.repeat(300))

      cy.wrap(null).then(() => vm.handleResize({ height: 10 }))
      cy.get('iframe').should('have.css', 'height', '100px')
      cy.wrap(null).then(() => vm.handleResize({ height: 1e9 }))
      cy.get('iframe').should('have.css', 'height', '20000px')
      cy.wrap(null).then(() => vm.handleResize({ height: 640.2 }))
      cy.get('iframe').should('have.css', 'height', '641px')
      cy.wrap(null).then(() => vm.handleResize({ height: NaN }))
      cy.get('iframe').should('have.css', 'height', '641px')
    })
  })
})
