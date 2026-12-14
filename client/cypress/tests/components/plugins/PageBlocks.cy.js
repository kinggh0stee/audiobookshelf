import PageBlocks from '@/components/plugins/PageBlocks.vue'
import FormFields from '@/components/plugins/FormFields.vue'
import TextInputWithLabel from '@/components/ui/TextInputWithLabel.vue'
import TextInput from '@/components/ui/TextInput.vue'
import Btn from '@/components/ui/Btn.vue'
import Strings from '@/strings/en-us.json'

describe('<PluginsPageBlocks />', () => {
  const formBlock = {
    type: 'form',
    name: 'addNote',
    submitLabel: 'Add note',
    formFields: [
      { name: 'note', type: 'text', label: 'Note', required: true },
      { name: 'count', type: 'number', label: 'Count' }
    ],
    values: { count: 3 }
  }
  const blocks = [
    { type: 'heading', text: 'Reports' },
    { type: 'text', text: 'Open reports\nfrom users', style: 'muted' },
    {
      type: 'stats',
      items: [
        { label: 'Open', value: '2' },
        { label: 'Closed', value: '5' }
      ]
    },
    {
      type: 'table',
      columns: [
        { key: 'title', label: 'Title' },
        { key: 'user', label: 'User' }
      ],
      rows: [
        { id: 'r1', cells: ['Wrong cover', 'alice'] },
        { id: 'r2', cells: ['Bad audio', 'bob'] }
      ],
      rowActions: [
        { name: 'close', label: 'Close', style: 'success', confirm: null },
        { name: 'delete', label: 'Delete', style: 'error', confirm: 'Delete this report?' }
      ],
      emptyText: null
    },
    { type: 'table', columns: [{ key: 'title', label: 'Title' }], rows: [], rowActions: [], emptyText: 'No closed reports' },
    {
      type: 'links',
      links: [
        { label: 'Docs', url: 'https://example.com/docs' },
        { label: 'Not a web link', url: 'javascript:alert(1)' }
      ]
    },
    formBlock,
    {
      type: 'buttons',
      buttons: [
        { name: 'refreshAll', label: 'Refresh all', style: 'primary', confirm: null },
        { name: 'clear', label: 'Clear all', style: 'error', confirm: 'Clear every report?' }
      ]
    }
  ]

  const stubs = {
    'plugins-form-fields': FormFields,
    'ui-text-input-with-label': TextInputWithLabel,
    'ui-text-input': TextInput,
    'ui-btn': Btn
  }

  function mountBlocks(propsData = {}) {
    const store = { commit: cy.spy().as('commit') }
    const mocks = {
      $store: store,
      $getString: (key, subs = []) => Strings[key].replace(/{(\d+)}/g, (match, index) => subs[index])
    }
    return cy.mount(PageBlocks, { propsData: { blocks, ...propsData }, stubs, mocks, listeners: { action: cy.spy().as('action') } })
  }

  function confirmPrompt() {
    return cy.get('@commit').should('have.been.calledOnceWith', 'globals/setConfirmPrompt').its('firstCall.args.1')
  }

  it('shows each block as text', () => {
    mountBlocks()

    cy.get('[data-block="heading"]').should('have.text', 'Reports')
    cy.get('[data-block="text"]').should('have.text', 'Open reports\nfrom users').and('have.class', 'text-gray-400').and('have.class', 'whitespace-pre-line')
    cy.get('[data-block="stats"]').should('contain.text', '2').and('contain.text', 'Open').and('contain.text', 'Closed')

    cy.get('[data-block="table"]')
      .first()
      .find('th')
      .then(($cells) => {
        expect([...$cells].map((cell) => cell.textContent.trim())).to.deep.equal(['Title', 'User', 'Actions'])
      })
    cy.get('tr[data-row="r2"] td').then(($cells) => {
      expect([...$cells].map((cell) => cell.textContent.replace(/\s+/g, ' ').trim())).to.deep.equal(['Bad audio', 'bob', 'Close Delete'])
    })
    cy.get('[data-block="table"]').eq(1).should('contain.text', 'No closed reports')

    cy.contains('a', 'Docs').should('have.attr', 'href', 'https://example.com/docs').and('have.attr', 'rel', 'noopener noreferrer')
    cy.contains('a', 'Not a web link').should('not.have.attr', 'href')

    cy.get('[data-form="addNote"] [data-field="count"] input').should('have.value', '3')
    cy.contains('button', 'Add note').should('have.attr', 'type', 'submit')
    cy.contains('button', 'Clear all').should('have.class', 'bg-error')
  })

  it('runs a row action for the row it was clicked in', () => {
    mountBlocks()

    cy.get('tr[data-row="r2"]').contains('button', 'Close').click()
    cy.get('@action').should('have.been.calledOnceWith', { action: 'close', rowId: 'r2', values: null })
    cy.get('@commit').should('not.have.been.called')

    cy.contains('button', 'Refresh all').click()
    cy.get('@action').its('lastCall.args.0').should('deep.equal', { action: 'refreshAll', rowId: null, values: null })
  })

  it('asks before running an action with a confirm message', () => {
    mountBlocks()
    // The confirm prompt closes on clicks outside of it
    const onDocumentClick = cy.spy().as('documentClick')
    cy.document().then((doc) => doc.addEventListener('click', onDocumentClick))

    cy.get('tr[data-row="r1"]').contains('button', 'Delete').click()
    cy.get('@documentClick').should('not.have.been.called')
    confirmPrompt().then((prompt) => {
      expect(prompt).to.include({ message: 'Delete this report?', type: 'yesNo', yesButtonText: 'Delete' })
      prompt.callback(false)
    })
    cy.get('@action').should('not.have.been.called')

    cy.get('@commit')
      .its('firstCall.args.1')
      .then((prompt) => prompt.callback(true))
    cy.get('@action').should('have.been.calledOnceWith', { action: 'delete', rowId: 'r1', values: null })
  })

  it('checks a form before sending it', () => {
    mountBlocks()

    cy.contains('button', 'Add note').click()
    cy.get('[data-field="note"] [role="alert"]').should('have.text', 'Required')
    cy.get('@action').should('not.have.been.called')

    cy.get('[data-field="note"] input').type('Looks fine{enter}')
    cy.get('@action').should('have.been.calledOnceWith', { action: 'addNote', rowId: null, values: { note: 'Looks fine', count: 3 } })
  })

  it('shows which action is running and disables the actions while one runs', () => {
    mountBlocks({ processing: { action: 'close', rowId: 'r2' } })

    cy.get('tr[data-row="r2"]').contains('button', 'Close').should('be.disabled').find('svg.animate-spin').should('exist')
    cy.get('tr[data-row="r1"]').contains('button', 'Close').should('not.be.disabled')

    mountBlocks({ disabled: true })
    cy.get('button').should('have.length', 7).and('be.disabled')
    cy.get('[data-field="note"] input').should('be.disabled')
  })

  it('shows the values of a form again when the page is loaded again', () => {
    mountBlocks().then(({ wrapper }) => {
      cy.get('[data-field="note"] input').type('Not sent')
      cy.wrap(null).then(() => wrapper.setProps({ blocks: [{ ...formBlock, values: { note: 'Saved', count: 1 } }] }))
    })

    cy.get('[data-field="note"] input').should('have.value', 'Saved')
    cy.get('[data-field="count"] input').should('have.value', '1')
  })
})
