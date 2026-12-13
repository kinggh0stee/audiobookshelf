import ConfigForm from '@/components/plugins/ConfigForm.vue'
import FormFields from '@/components/plugins/FormFields.vue'
import TextInputWithLabel from '@/components/ui/TextInputWithLabel.vue'
import TextInput from '@/components/ui/TextInput.vue'
import Dropdown from '@/components/ui/Dropdown.vue'
import Btn from '@/components/ui/Btn.vue'
import Strings from '@/strings/en-us.json'

describe('<PluginsConfigForm />', () => {
  const formFields = [
    { name: 'url', type: 'text', label: 'URL', required: true, pattern: 'https://.*' },
    {
      name: 'mode',
      type: 'select',
      label: 'Mode',
      default: 'fast',
      options: [
        { value: 'fast', label: 'Fast' },
        { value: 'slow', label: 'Slow' }
      ]
    }
  ]

  function mountForm({ config = { url: 'https://a', mode: null }, post = cy.stub().resolves({ message: 'Saved by plugin', plugin: { id: 'p' } }) } = {}) {
    const onSaved = cy.spy().as('saved')
    const toast = { success: cy.spy().as('toastSuccess'), error: cy.spy().as('toastError') }
    const mocks = {
      $getString: (key, subs = []) => Strings[key].replace(/{(\d+)}/g, (match, index) => subs[index]),
      $store: { state: { libraries: { libraries: [] } }, getters: {} },
      $axios: { $post: post },
      $toast: toast
    }
    const stubs = {
      'plugins-form-fields': FormFields,
      'ui-text-input-with-label': TextInputWithLabel,
      'ui-text-input': TextInput,
      'ui-dropdown': Dropdown,
      'ui-btn': Btn
    }
    cy.mount(ConfigForm, { propsData: { formFields, config, saveUrl: '/api/plugins/p/user-config' }, stubs, mocks, listeners: { saved: onSaved } })
    return post
  }

  it('shows saved values, including a saved empty value instead of the default', () => {
    mountForm()
    cy.get('input').first().should('have.value', 'https://a')
    cy.get('button[aria-haspopup="menu"]').should('contain.text', 'None')
    cy.contains('button', 'Save').should('be.disabled')
  })

  it('does not send values that break the rules', () => {
    const post = mountForm()
    cy.get('input').first().clear().type('ftp://b')
    cy.contains('button', 'Save').should('not.be.disabled').click()
    cy.get('@toastError').should('have.been.calledOnceWith', 'Some fields need to be changed')
    cy.get('[role="alert"]').should('have.text', 'Not in the expected format')
    cy.wrap(post).should('not.have.been.called')
  })

  it('sends the values and reports the save', () => {
    const post = mountForm()
    cy.get('input').first().clear().type('https://b')
    cy.contains('button', 'Save').click()
    cy.wrap(post).should('have.been.calledOnceWith', '/api/plugins/p/user-config', { config: { url: 'https://b', mode: null } })
    cy.get('@saved').should('have.been.calledOnceWith', { message: 'Saved by plugin', plugin: { id: 'p' } })
    cy.get('@toastSuccess').should('have.been.calledOnceWith', 'Saved by plugin')
  })

  it('shows the error the server sends', () => {
    mountForm({ post: cy.stub().rejects({ response: { data: 'Plugin rejected your settings' } }) })
    cy.get('input').first().clear().type('https://c')
    cy.contains('button', 'Save').click()
    cy.get('@toastError').should('have.been.calledOnceWith', 'Plugin rejected your settings')
    cy.get('@saved').should('not.have.been.called')
  })

  it('resets changes to the saved values', () => {
    mountForm()
    cy.get('input').first().clear().type('https://changed')
    cy.contains('button', 'Reset').click()
    cy.get('input').first().should('have.value', 'https://a')
    cy.contains('button', 'Save').should('be.disabled')
  })
})
