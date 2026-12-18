import InstalledRow from '@/components/plugins/InstalledRow.vue'
import Btn from '@/components/ui/Btn.vue'
import Permissions from '@/components/plugins/Permissions.vue'
import Strings from '@/strings/en-us.json'

describe('<PluginsInstalledRow />', () => {
  const basePlugin = {
    id: '6f1c2c8e-5f7e-4d55-9a37-0c6a3c1f9b10',
    path: '/metadata/plugins/report',
    name: 'Report',
    version: '1.0.0',
    owner: 'someone',
    description: 'Reports issues',
    status: 'running',
    isDev: false,
    isEnabled: true,
    hasRecord: true,
    wasApproved: true,
    error: null,
    hash: 'abc',
    source: null
  }

  const stubs = {
    'ui-btn': Btn,
    'plugins-permissions': Permissions,
    'nuxt-link': {
      props: ['to'],
      render(h) {
        return h('a', { attrs: { href: this.to } }, this.$slots.default)
      }
    }
  }

  const mocks = {
    $getString: (key, subs = []) => Strings[key].replace(/{(\d+)}/g, (match, index) => subs[index])
  }

  function mountRow(plugin, propsData = {}) {
    const listeners = {}
    ;['update', 'enable', 'reload', 'disable', 'uninstall'].forEach((name) => {
      listeners[name] = cy.spy().as(name)
    })
    cy.mount(InstalledRow, { propsData: { plugin: { ...basePlugin, ...plugin }, canManage: true, ...propsData }, stubs, mocks, listeners })
  }

  function buttonTexts() {
    return cy.get('button').then(($buttons) => [...$buttons].map((button) => button.textContent.trim()))
  }

  it('asks the root user to approve a new plugin', () => {
    mountRow({ status: 'awaitingApproval', wasApproved: false, hasRecord: false, isEnabled: false })

    cy.contains('span', 'Needs approval').should('exist')
    cy.contains('New plugin. Check its files, then approve and enable it.').should('exist')
    cy.get('a').should('not.exist')
    buttonTexts().should('deep.equal', ['Approve & Enable', 'Uninstall'])

    cy.contains('button', 'Approve & Enable').click()
    cy.get('@enable').should('have.been.calledOnce')
    cy.get('@enable').its('firstCall.args.0.id').should('equal', basePlugin.id)
  })

  it('says where a plugin was installed from', () => {
    mountRow({ source: { type: 'url', url: 'https://example.com/report.zip' } })
    cy.contains('Installed from https://example.com/report.zip').should('exist')
  })

  it('names the file a plugin was installed from', () => {
    mountRow({ source: { type: 'file', filename: 'report-1.0.0.zip' } })
    cy.contains('Installed from the file "report-1.0.0.zip"').should('exist')
  })

  it('says when the files of an approved plugin changed', () => {
    mountRow({ status: 'awaitingApproval', wasApproved: true, isEnabled: true })

    cy.contains("The plugin's files changed after it was approved.").should('exist')
  })

  it('offers updates and lifecycle actions for a running plugin', () => {
    mountRow({ source: { type: 'repository', repositoryName: 'Community' } }, { update: { latestVersion: '1.1.0' } })

    cy.contains('span', 'Running').should('exist')
    cy.contains('span', 'Update available: v1.1.0').should('exist')
    cy.contains('Installed from Community').should('exist')
    cy.get('a').first().should('have.attr', 'href', `/config/plugins/${basePlugin.id}`)
    buttonTexts().should('deep.equal', ['Update', 'Reload', 'Disable', 'Uninstall'])

    cy.contains('button', 'Update').click()
    cy.get('@update').should('have.been.calledOnce')
  })

  it('shows why a plugin failed and lets the root user retry it', () => {
    mountRow({ status: 'failed', error: 'init failed: boom' })

    cy.contains('span', 'Failed').should('exist')
    cy.contains('init failed: boom').should('exist')
    buttonTexts().should('deep.equal', ['Reload', 'Disable', 'Uninstall'])
  })

  it('has no actions for plugins without a valid manifest', () => {
    mountRow({ id: null, status: 'failed', error: 'manifest.json is missing', hasRecord: false })

    cy.contains('manifest.json is missing').should('exist')
    cy.get('button').should('not.exist')
    cy.get('a').should('not.exist')
  })

  it('does not uninstall development plugins', () => {
    mountRow({ isDev: true, status: 'disabled', isEnabled: false })

    cy.contains('From the development plugins directory').should('exist')
    buttonTexts().should('deep.equal', ['Enable'])
  })

  it('shows no actions to admins who are not root', () => {
    mountRow({}, { canManage: false })

    cy.get('button').should('not.exist')
    cy.get('a').should('have.length', 2)
  })

  it('keeps action clicks from reaching the page, so they can open a confirm prompt', () => {
    // The confirm prompt closes on clicks outside of it
    mountRow({ status: 'awaitingApproval', wasApproved: false })
    const onDocumentClick = cy.spy().as('documentClick')
    cy.document().then((doc) => doc.addEventListener('click', onDocumentClick))

    cy.contains('button', 'Approve & Enable').click()
    cy.get('@enable').should('have.been.calledOnce')
    cy.get('@documentClick').should('not.have.been.called')
  })

  it('disables the actions while a change is running', () => {
    mountRow({}, { disabled: true, processing: 'reload' })

    cy.get('button').should('have.length', 3).and('be.disabled')
  })

  it('says why a plugin is restarting and lets the root user reload or disable it', () => {
    mountRow({ status: 'restarting', error: 'The plugin process exited with code 1. Restarting in 5 seconds.' })

    cy.contains('span', 'Restarting').should('have.class', 'text-warning')
    cy.contains('p', 'The plugin process exited with code 1. Restarting in 5 seconds.').should('have.class', 'text-warning')
    buttonTexts().should('deep.equal', ['Reload', 'Disable', 'Uninstall'])
  })

  it('lists the permissions of the plugin', () => {
    const manifest = { config: { formFields: [{ name: 'webhookUrl', type: 'text', label: 'Webhook URL' }] } }
    mountRow({ manifest, permissions: { network: [{ configField: 'webhookUrl' }], events: ['user.login'], libraryItems: false, users: true, fullAccess: false } })

    cy.get('[data-permission]').then(($items) => {
      expect([...$items].map((item) => item.dataset.permission)).to.deep.equal(['language', 'notifications', 'group'])
    })
    cy.contains('li', 'Connect to the host in the "Webhook URL" setting').should('exist')

    mountRow({ permissions: { network: [], events: [], libraryItems: false, users: false, fullAccess: true } })
    cy.get('[data-permission="warning"]').should('contain.text', 'Full access')

    // Plugins without a valid manifest have no permissions to show
    mountRow({ id: null, status: 'failed', error: 'manifest.json is missing', permissions: null })
    cy.get('[data-permission]').should('not.exist')
  })

  describe('signature', () => {
    const keyA = { publicKey: 'A'.repeat(43) + '=', keyId: 'aaaa bbbb cccc dddd' }
    const keyB = { publicKey: 'B'.repeat(43) + '=', keyId: 'eeee ffff 0000 1111' }
    const trustedKeys = [{ publicKey: keyA.publicKey, keyId: keyA.keyId, name: 'Jane Doe', addedAt: 1 }]

    it('shows who signed the plugin, by name when the key is trusted', () => {
      mountRow({ signature: { status: 'valid', ...keyA, error: null }, signingKey: keyA }, { trustedKeys })
      cy.contains('Signed by Jane Doe (key aaaa bbbb cccc dddd)').should('have.class', 'text-success')
      cy.contains('Earlier versions').should('not.exist')
    })

    it('shows the key id of a key that is not trusted', () => {
      mountRow({ signature: { status: 'valid', ...keyB, error: null }, signingKey: keyB }, { trustedKeys })
      cy.contains('Signed with key eeee ffff 0000 1111').should('not.have.class', 'text-success')
    })

    it('shows unsigned and invalid signatures, and the key the approved version was signed with', () => {
      mountRow({ status: 'awaitingApproval', signature: { status: 'unsigned', publicKey: null, keyId: null, error: null }, signingKey: keyA }, { trustedKeys })
      cy.contains('Not signed').should('exist')
      cy.contains('Earlier versions: Signed by Jane Doe (key aaaa bbbb cccc dddd). New versions need the same key or a trusted key.').should('have.class', 'text-warning')

      mountRow({ status: 'awaitingApproval', signature: { status: 'invalid', ...keyB, error: 'The files changed' }, signingKey: null })
      cy.contains('Invalid signature: The files changed').should('have.class', 'text-error')
    })

    it('shows nothing for development plugins', () => {
      mountRow({ isDev: true, signature: null, signingKey: null })
      cy.contains('signed', { matchCase: false }).should('not.exist')
    })
  })
})
