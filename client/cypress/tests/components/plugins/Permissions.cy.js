import Permissions from '@/components/plugins/Permissions.vue'
import { describePermissions } from '@/plugins/pluginPermissions'
import Strings from '@/strings/en-us.json'

describe('<PluginsPermissions />', () => {
  const getString = (key, subs = []) => Strings[key].replace(/{(\d+)}/g, (match, index) => subs[index])
  const mocks = { $getString: getString }
  const vm = { $strings: Strings, $getString: getString }

  const noPermissions = { network: [], events: [], libraryItems: false, users: false, fullAccess: false }
  const configFields = [{ name: 'webhookUrl', type: 'text', label: 'Webhook URL' }]

  function mountPermissions(propsData) {
    cy.mount(Permissions, { propsData, mocks })
  }

  function permissionTexts() {
    return cy.get('li').then(($items) => [...$items].map((item) => [item.dataset.permission, item.textContent.replace(/\s+/g, ' ').trim()]))
  }

  it('lists each permission a plugin asks for', () => {
    mountPermissions({
      permissions: { network: ['api.example.com', '*.example.org', { configField: 'webhookUrl' }], events: ['user.login', 'mediaProgress.finished'], libraryItems: true, users: true, fullAccess: false },
      configFields
    })

    permissionTexts().should('deep.equal', [
      ['language', 'language Connect to api.example.com, *.example.org, the host in the "Webhook URL" setting'],
      ['notifications', 'notifications Server events: user.login, mediaProgress.finished'],
      ['library_books', 'library_books Read library items'],
      ['group', 'group Look up users']
    ])
    cy.get('li.text-warning').should('not.exist')
  })

  it('warns about plugins that may connect to any host', () => {
    mountPermissions({ permissions: { ...noPermissions, network: ['*'] } })

    permissionTexts().should('deep.equal', [['language', 'language Connect to any host']])
    cy.get('li[data-permission="language"]').should('have.class', 'text-warning')
  })

  it('names a setting by its key when the plugin has no such field', () => {
    mountPermissions({ permissions: { ...noPermissions, network: [{ configField: 'missing' }] } })

    cy.contains('li', 'Connect to the host in the "missing" setting').should('exist')
  })

  it('shows full access as a single warning', () => {
    mountPermissions({ permissions: { ...noPermissions, network: ['api.example.com'], users: true, fullAccess: true } })

    permissionTexts().should('deep.equal', [['warning', 'warning Full access: runs inside the server, with full access to your server and its data']])
    cy.get('li[data-permission="warning"]').should('have.class', 'text-warning')
  })

  it('says when a plugin asks for nothing', () => {
    mountPermissions({ permissions: noPermissions })

    permissionTexts().should('deep.equal', [['none', 'verified_user No permissions: only its own settings and data']])
  })

  it('says when the repository does not list the permissions', () => {
    mountPermissions({ permissions: null })

    cy.get('ul').should('not.exist')
    cy.contains('p', 'The repository does not list the permissions of this version').should('exist')
  })

  it('describes the permissions in one sentence for confirm prompts', () => {
    expect(describePermissions(null, [], vm)).to.equal(Strings.MessagePluginPermissionsNotListed)
    expect(describePermissions({ ...noPermissions, fullAccess: true }, [], vm)).to.equal(Strings.MessagePluginAsksForFullAccess)
    expect(describePermissions(noPermissions, [], vm)).to.equal(Strings.MessagePluginAsksForNothing)
    expect(describePermissions({ ...noPermissions, network: [{ configField: 'webhookUrl' }], users: true }, configFields, vm)).to.equal('Permissions it asks for: Connect to the host in the "Webhook URL" setting; Look up users.')
  })
})
