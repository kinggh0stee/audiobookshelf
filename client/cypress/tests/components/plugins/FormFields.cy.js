import FormFields from '@/components/plugins/FormFields.vue'
import ToggleSwitch from '@/components/ui/ToggleSwitch.vue'
import TextareaWithLabel from '@/components/ui/TextareaWithLabel.vue'
import TextareaInput from '@/components/ui/TextareaInput.vue'
import Dropdown from '@/components/ui/Dropdown.vue'
import TextInputWithLabel from '@/components/ui/TextInputWithLabel.vue'
import TextInput from '@/components/ui/TextInput.vue'
import Btn from '@/components/ui/Btn.vue'
import MultiSelectDropdown from '@/components/ui/MultiSelectDropdown.vue'
import MultiSelect from '@/components/ui/MultiSelect.vue'
import Strings from '@/strings/en-us.json'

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
    'ui-btn': Btn,
    'ui-multi-select-dropdown': MultiSelectDropdown,
    'ui-multi-select': MultiSelect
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

  describe('plugin API 1 fields', () => {
    const libraries = [
      { id: 'lib-books', name: 'Books' },
      { id: 'lib-podcasts', name: 'Podcasts' }
    ]
    const users = [
      { id: 'user-alice', username: 'alice' },
      { id: 'user-bob', username: 'bob' }
    ]

    function mountWith(fields, fieldValues, { isAdmin = true, propsData = {} } = {}) {
      const onInput = cy.spy().as('input')
      const getUsers = cy.stub().as('getUsers').resolves({ users })
      const mocks = {
        $getString: (key, subs = []) => Strings[key].replace(/{(\d+)}/g, (match, index) => subs[index]),
        $store: { state: { libraries: { libraries } }, getters: { 'user/getIsAdminOrUp': isAdmin } },
        $axios: { $get: getUsers }
      }
      return cy.mount(FormFields, { propsData: { formFields: fields, value: fieldValues, ...propsData }, stubs, mocks, listeners: { input: onInput } })
    }

    const conditionalFields = [
      { type: 'section', label: 'Delivery', description: 'How reports are sent' },
      {
        name: 'mode',
        type: 'select',
        label: 'Mode',
        required: true,
        options: [
          { value: 'webhook', label: 'Webhook' },
          { value: 'email', label: 'Email' }
        ]
      },
      { name: 'url', type: 'text', label: 'URL', showIf: { field: 'mode', equals: ['webhook'] } },
      { name: 'verbose', type: 'checkbox', label: 'Verbose', showIf: { field: 'url', equals: ['x'] } },
      { type: 'section', label: 'Email settings', showIf: { field: 'mode', equals: ['email'] } },
      { name: 'address', type: 'text', label: 'Address' }
    ]

    it('shows fields and sections only when their conditions are met', () => {
      mountWith(conditionalFields, { mode: 'webhook', url: 'x', verbose: false, address: '' })
      cy.contains('p', 'Delivery').should('exist')
      cy.contains('p', 'How reports are sent').should('exist')
      cy.contains('label', 'URL').should('exist')
      cy.get('#plugin-field-verbose').should('have.text', 'Verbose')
      cy.contains('Email settings').should('not.exist')
      cy.contains('label', 'Address').should('not.exist')

      // A field that depends on a hidden field is hidden too, whatever its value
      mountWith(conditionalFields, { mode: 'email', url: 'x', verbose: false, address: '' })
      cy.contains('label', 'URL').should('not.exist')
      cy.get('#plugin-field-verbose').should('not.exist')
      cy.contains('p', 'Email settings').should('exist')
      cy.contains('label', 'Address').should('exist')
    })

    it('picks several options and libraries, and adds tags', () => {
      const fields = [
        {
          name: 'formats',
          type: 'select',
          multiple: true,
          label: 'Formats',
          options: [
            { value: 'mp3', label: 'MP3' },
            { value: 'm4b', label: 'M4B' }
          ]
        },
        { name: 'libraries', type: 'library', multiple: true, label: 'Libraries' },
        { name: 'tags', type: 'tags', label: 'Tags' }
      ]
      const fieldValues = { formats: ['mp3'], libraries: [], tags: ['fantasy'] }
      mountWith(fields, fieldValues)

      cy.get('[data-field="formats"]').should('contain.text', 'MP3').find('.cursor-pointer').first().click()
      cy.contains('li[role="option"]', 'M4B').click()
      cy.get('@input')
        .its('lastCall.args.0')
        .should('deep.equal', { ...fieldValues, formats: ['mp3', 'm4b'] })
      // The menu stays open for more picks. Clicking the field again closes it.
      cy.get('[data-field="formats"]').find('.cursor-pointer').first().click()
      cy.contains('li[role="option"]', 'M4B').should('not.be.visible')

      cy.get('[data-field="libraries"]').find('.cursor-pointer').first().click()
      cy.contains('li[role="option"]', 'Podcasts').click()
      cy.get('@input')
        .its('lastCall.args.0')
        .should('deep.equal', { ...fieldValues, libraries: ['lib-podcasts'] })
      cy.get('[data-field="libraries"]').find('.cursor-pointer').first().click()
      cy.contains('li[role="option"]', 'Podcasts').should('not.be.visible')

      cy.get('[data-field="tags"]').should('contain.text', 'fantasy').find('input').type('space opera{enter}')
      cy.get('@input')
        .its('lastCall.args.0')
        .should('deep.equal', { ...fieldValues, tags: ['fantasy', 'space opera'] })
    })

    it('lets optional pickers be emptied and lists users for admins', () => {
      const fields = [
        { name: 'library', type: 'library', label: 'Library' },
        { name: 'owner', type: 'user', label: 'Owner', required: true }
      ]
      mountWith(fields, { library: 'lib-books', owner: null })
      cy.get('@getUsers').should('have.been.calledOnceWith', '/api/users')

      cy.get('[data-field="library"] button[aria-haspopup="menu"]').should('contain.text', 'Books').click()
      cy.contains('li[role="menuitem"]', 'None').click()
      cy.get('@input').its('lastCall.args.0').should('deep.equal', { library: null, owner: null })

      // Required pickers have no "None"
      cy.get('[data-field="owner"] button[aria-haspopup="menu"]').click()
      cy.get('[data-field="owner"] li[role="menuitem"]').should('have.length', 2).first().should('contain.text', 'alice')
    })

    it('does not ask for the user list without admin rights', () => {
      mountWith([{ name: 'owner', type: 'user', label: 'Owner' }], { owner: null }, { isAdmin: false })
      cy.get('[data-field="owner"]').should('exist')
      cy.get('@getUsers').should('not.have.been.called')
    })

    it('shows rule errors after validate, skipping hidden fields', () => {
      const fields = [
        { name: 'code', type: 'text', label: 'Code', required: true, pattern: '[A-Z]{3}' },
        { name: 'count', type: 'number', label: 'Count', min: 1, max: 5 },
        {
          name: 'picks',
          type: 'select',
          multiple: true,
          maxItems: 1,
          label: 'Picks',
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' }
          ]
        },
        { name: 'note', type: 'text', label: 'Note', required: true, showIf: { field: 'count', equals: [3] } }
      ]
      mountWith(fields, { code: 'ab', count: 9, picks: ['a', 'b'], note: '' }).then(({ component }) => {
        cy.get('[role="alert"]').should('not.exist')
        cy.wrap(null).then(() => {
          expect(component.validate()).to.deep.equal(['Not in the expected format', 'Can be at most 5', 'Can have at most 1 values'])
        })
      })
      cy.get('[data-field="code"] [role="alert"]').should('have.text', 'Not in the expected format')
      cy.get('[data-field="count"] [role="alert"]').should('have.text', 'Can be at most 5')
      cy.get('[data-field="picks"] [role="alert"]').should('have.text', 'Can have at most 1 values')

      mountWith(fields, { code: '', count: 3, picks: [], note: ' ' }).then(({ component }) => {
        cy.wrap(null).then(() => {
          expect(component.validate()).to.deep.equal(['Required', 'Required'])
        })
      })
      cy.get('[data-field="note"] [role="alert"]').should('have.text', 'Required')
    })

    it('accepts an empty password field that keeps a saved password', () => {
      const fields = [{ name: 'token', type: 'password', label: 'Token', required: true }]
      mountWith(fields, { token: '' }, { propsData: { secretsSet: ['token'] } }).then(({ component }) => {
        cy.wrap(null).then(() => expect(component.validate()).to.deep.equal([]))
      })
      mountWith(fields, { token: null }, { propsData: { secretsSet: ['token'] } }).then(({ component }) => {
        cy.wrap(null).then(() => expect(component.validate()).to.deep.equal(['Required']))
      })
    })
  })
})
