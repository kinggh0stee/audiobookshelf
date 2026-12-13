import FormFields from '@/components/plugins/FormFields.vue'
import ToggleSwitch from '@/components/ui/ToggleSwitch.vue'
import TextareaWithLabel from '@/components/ui/TextareaWithLabel.vue'
import TextareaInput from '@/components/ui/TextareaInput.vue'
import Dropdown from '@/components/ui/Dropdown.vue'
import TextInputWithLabel from '@/components/ui/TextInputWithLabel.vue'
import TextInput from '@/components/ui/TextInput.vue'
import Btn from '@/components/ui/Btn.vue'

describe('<PluginsFormFields />', () => {
  const formFields = [
    { name: 'address', type: 'text', label: 'Address', placeholder: 'https://example.com', required: true, description: 'Where to send reports' },
    { name: 'secret', type: 'password', label: 'Secret' },
    { name: 'retries', type: 'number', label: 'Retries' },
    { name: 'notes', type: 'textarea', label: 'Notes' },
    { name: 'enabled', type: 'checkbox', label: 'Enabled' },
    {
      name: 'level',
      type: 'select',
      label: 'Level',
      options: [
        { value: 'low', label: 'Low' },
        { value: 'high', label: 'High' }
      ]
    }
  ]
  const value = { address: '', secret: 's3cret', retries: null, notes: '', enabled: false, level: 'low' }

  const stubs = {
    'ui-toggle-switch': ToggleSwitch,
    'ui-textarea-with-label': TextareaWithLabel,
    'ui-textarea-input': TextareaInput,
    'ui-dropdown': Dropdown,
    'ui-text-input-with-label': TextInputWithLabel,
    'ui-text-input': TextInput,
    'ui-btn': Btn
  }

  function mountFormFields(propsData = {}) {
    const onInput = cy.spy().as('input')
    cy.mount(FormFields, { propsData: { formFields, value, ...propsData }, stubs, listeners: { input: onInput } })
  }

  function lastInput() {
    return cy.get('@input').its('lastCall.args.0')
  }

  it('renders a labelled control for each field type', () => {
    mountFormFields()

    cy.contains('label', 'Address *').should('exist')
    cy.get('input[placeholder="https://example.com"]').should('have.attr', 'type', 'text')
    cy.contains('p', 'Where to send reports').should('exist')
    cy.contains('label', 'Secret').should('exist')
    cy.get('input[type="password"]').should('have.value', 's3cret')
    cy.get('input[type="number"]').should('have.value', '')
    cy.get('textarea').should('have.length', 1)
    cy.get('#plugin-field-enabled').should('have.text', 'Enabled')
    cy.get('[role="checkbox"]').should('have.attr', 'aria-labelledby', 'plugin-field-enabled').and('not.have.attr', 'aria-checked')
    cy.get('button[aria-haspopup="menu"]').should('contain.text', 'Low')
  })

  it('emits the whole value with the changed text field', () => {
    mountFormFields()

    cy.get('input[placeholder="https://example.com"]').type('abc')
    lastInput().should('deep.equal', { ...value, address: 'abc' })
  })

  it('emits numbers as numbers and an empty number as null', () => {
    mountFormFields()

    cy.get('input[type="number"]').type('42')
    lastInput().should('deep.equal', { ...value, retries: 42 })

    cy.get('input[type="number"]').clear()
    lastInput().should('deep.equal', { ...value, retries: null })
  })

  it('emits checkbox and select changes', () => {
    mountFormFields()

    cy.get('[role="checkbox"]').click()
    lastInput().should('deep.equal', { ...value, enabled: true })

    cy.get('button[aria-haspopup="menu"]').click()
    cy.contains('li[role="menuitem"]', 'High').click()
    lastInput().should('deep.equal', { ...value, level: 'high' })
  })

  it('keeps a saved password unless a new one is typed or it is cleared', () => {
    mountFormFields({ value: { ...value, secret: '' }, secretsSet: ['secret'] })

    cy.get('input[type="password"]').should('have.value', '').and('have.attr', 'placeholder', 'Saved. Leave empty to keep it.')
    cy.contains('button', 'Clear').click()
    lastInput().should('deep.equal', { ...value, secret: null })
  })

  it('shows that a saved password will be removed', () => {
    mountFormFields({ value: { ...value, secret: null }, secretsSet: ['secret'] })

    cy.get('input[type="password"]').should('have.value', '').and('have.attr', 'placeholder', 'Removed when you save')
    cy.contains('button', 'Clear').should('not.exist')
    cy.get('input[type="password"]').type('new')
    lastInput().should('deep.equal', { ...value, secret: 'new' })
  })

  it('disables every control when disabled', () => {
    mountFormFields({ disabled: true })

    cy.get('input').should('have.length', 3).and('be.disabled')
    cy.get('textarea').should('be.disabled')
    cy.get('button[aria-haspopup="menu"]').should('be.disabled')

    cy.get('[role="checkbox"]').click()
    cy.get('@input').should('not.have.been.called')
  })
})
