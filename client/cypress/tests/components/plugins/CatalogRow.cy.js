import CatalogRow from '@/components/plugins/CatalogRow.vue'
import Btn from '@/components/ui/Btn.vue'
import Dropdown from '@/components/ui/Dropdown.vue'
import Permissions from '@/components/plugins/Permissions.vue'
import Strings from '@/strings/en-us.json'

describe('<PluginsCatalogRow />', () => {
  const release = (version, extra = {}) => ({ version, apiVersion: 1, requiredServerVersion: null, downloadUrl: `https://example.com/${version}.zip`, sha256: 'a'.repeat(64), changelog: null, releasedAt: null, incompatibility: null, ...extra })

  const basePlugin = {
    repositoryId: 'repo-1',
    id: '6f1c2c8e-5f7e-4d55-9a37-0c6a3c1f9b10',
    name: 'Report',
    owner: 'someone',
    description: 'Reports issues',
    repositoryUrl: 'https://example.com/report',
    documentationUrl: null,
    releases: [release('2.0.0', { incompatibility: 'Needs Audiobookshelf >=9.0.0' }), release('1.1.0', { changelog: 'Fixed things', releasedAt: '2026-11-02T12:00:00Z' }), release('1.0.0')],
    latestVersion: '1.1.0',
    installed: null,
    installConflict: null,
    updateAvailable: false
  }

  const stubs = {
    'ui-btn': Btn,
    'ui-dropdown': Dropdown,
    'plugins-permissions': Permissions
  }

  const mocks = {
    $getString: (key, subs = []) => Strings[key].replace(/{(\d+)}/g, (match, index) => subs[index]),
    $store: {
      getters: {
        getServerSetting: () => 'yyyy-MM-dd'
      }
    }
  }

  // Like the server: compare each release with the installed version
  const compareVersions = (a, b) => {
    const [pa, pb] = [a, b].map((version) => version.split('.').map(Number))
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1
    return 0
  }

  function mountRow(plugin = {}, propsData = {}) {
    const onInstall = cy.spy().as('install')
    const merged = { ...basePlugin, ...plugin }
    merged.releases = merged.releases.map((release) => ({ ...release, installedComparison: merged.installed ? compareVersions(release.version, merged.installed.version) : null }))
    cy.mount(CatalogRow, { propsData: { plugin: merged, repositoryName: 'Community', canManage: true, ...propsData }, stubs, mocks, listeners: { install: onInstall } })
  }

  function selectVersion(text) {
    cy.get('button[aria-haspopup="menu"]').click()
    cy.contains('li[role="menuitem"]', text).click()
  }

  it('installs the newest version that works with this server', () => {
    mountRow()

    cy.contains('someone · Community').should('exist')
    cy.get('button[aria-haspopup="menu"]').should('contain.text', 'v1.1.0 (latest)')
    cy.contains('Released 2026-11-02').should('exist')
    cy.contains('Fixed things').should('exist')
    cy.contains('a', 'Repository').should('have.attr', 'href', 'https://example.com/report')

    cy.contains('button', 'Install').click()
    cy.get('@install').should('have.been.calledOnceWith', Cypress.sinon.match({ id: basePlugin.id }), '1.1.0', 'Install')
  })

  it('keeps the install click from reaching the page, so it can open a confirm prompt', () => {
    // The confirm prompt closes on clicks outside of it
    mountRow()
    const onDocumentClick = cy.spy().as('documentClick')
    cy.document().then((doc) => doc.addEventListener('click', onDocumentClick))

    cy.contains('button', 'Install').click()
    cy.get('@install').should('have.been.calledOnce')
    cy.get('@documentClick').should('not.have.been.called')
  })

  it('does not install versions that do not work with this server', () => {
    mountRow()

    selectVersion('v2.0.0 (not compatible)')
    cy.contains('Needs Audiobookshelf >=9.0.0').should('exist')
    cy.contains('button', 'Install').should('be.disabled').and('not.have.class', 'bg-success')

    selectVersion('v1.1.0 (latest)')
    cy.contains('button', 'Install').should('not.be.disabled').and('have.class', 'bg-success')
  })

  it('names the change for an installed plugin', () => {
    mountRow({ installed: { version: '1.0.0', status: 'running', isFromThisRepository: true }, updateAvailable: true })

    cy.contains('span', 'Installed: v1.0.0').should('exist')
    cy.contains('span', 'Update available: v1.1.0').should('exist')
    cy.contains('button', 'Update').should('not.be.disabled')

    selectVersion('v1.0.0')
    cy.contains('button', 'Reinstall').click()
    cy.get('@install').should('have.been.calledOnceWith', Cypress.sinon.match.object, '1.0.0', 'Reinstall')
  })

  it('offers an update when the installed version is not in the repository', () => {
    mountRow({ installed: { version: '0.9.0', status: 'running', isFromThisRepository: false }, updateAvailable: true })

    cy.contains('button', 'Update').should('not.be.disabled')
    selectVersion('v1.0.0')
    cy.contains('button', 'Update').should('exist')
  })

  it('explains why a plugin cannot be installed from this repository', () => {
    mountRow({ installed: { version: '1.0.0', status: 'running', isFromThisRepository: false }, installConflict: 'Installed from the repository "Other".' })

    cy.contains('Installed from the repository "Other".').should('exist')
    cy.contains('button', 'Update').should('be.disabled').and('not.have.class', 'bg-success')
  })

  it('only links http and https addresses', () => {
    mountRow({ repositoryUrl: 'javascript:alert(1)', documentationUrl: 'https://example.com/docs' })

    cy.contains('a', 'Documentation').should('have.attr', 'href', 'https://example.com/docs')
    cy.contains('a', 'Repository').should('not.exist')
  })

  it('hides the install button from admins who are not root', () => {
    mountRow({}, { canManage: false })

    cy.contains('button', 'Install').should('not.exist')
    cy.get('button[aria-haspopup="menu"]').should('exist')
  })

  it('shows the permissions of the selected version', () => {
    const permissions = { network: ['api.example.com'], events: [], libraryItems: true, users: false, fullAccess: false }
    mountRow({ releases: [release('1.1.0', { permissions }), release('1.0.0', { permissions: null })] })

    cy.get('[data-permission]').then(($items) => {
      expect([...$items].map((item) => item.textContent.replace(/\s+/g, ' ').trim())).to.deep.equal(['language Connect to api.example.com', 'library_books Read library items'])
    })

    selectVersion('v1.0.0')
    cy.get('[data-permission]').should('not.exist')
    cy.contains('The repository does not list the permissions of this version').should('exist')
  })

  it('shows the key the repository lists, by name when it is trusted', () => {
    const signingKey = { publicKey: 'A'.repeat(43) + '=', keyId: 'aaaa bbbb cccc dddd' }
    mountRow({ signingKey })
    cy.contains('Signed with key aaaa bbbb cccc dddd').should('exist')

    mountRow({ signingKey }, { trustedKeys: [{ publicKey: signingKey.publicKey, keyId: signingKey.keyId, name: 'Jane Doe', addedAt: 1 }] })
    cy.contains('Signed by Jane Doe (key aaaa bbbb cccc dddd)').should('have.class', 'text-success')

    mountRow({ signingKey: null })
    cy.contains('Signed').should('not.exist')
  })
})
