import SigningSettings from '@/components/plugins/SigningSettings.vue'
import Btn from '@/components/ui/Btn.vue'
import ToggleSwitch from '@/components/ui/ToggleSwitch.vue'
import TextInputWithLabel from '@/components/ui/TextInputWithLabel.vue'
import TextInput from '@/components/ui/TextInput.vue'
import Strings from '@/strings/en-us.json'

describe('<PluginsSigningSettings />', () => {
  const key = { publicKey: 'A'.repeat(43) + '=', keyId: 'aaaa bbbb cccc dddd', name: 'Jane Doe', addedAt: 1 }
  const stubs = { 'ui-btn': Btn, 'ui-toggle-switch': ToggleSwitch, 'ui-text-input-with-label': TextInputWithLabel, 'ui-text-input': TextInput }

  function mountSettings(settings, { canManage = true, axios = {} } = {}) {
    const updated = cy.spy().as('updated')
    const commit = cy.spy().as('commit')
    const mocks = {
      $getString: (stringKey, subs = []) => Strings[stringKey].replace(/{(\d+)}/g, (match, index) => subs[index]),
      $axios: { $patch: cy.stub().resolves(settings), $post: cy.stub().resolves(settings), $delete: cy.stub().resolves(settings), ...axios },
      $toast: { success: cy.spy().as('toastSuccess'), error: cy.spy().as('toastError') },
      $store: { commit }
    }
    cy.mount(SigningSettings, { propsData: { settings, canManage }, stubs, mocks, listeners: { updated } })
    return mocks
  }

  it('lists trusted keys and shows no controls to users who are not root', () => {
    mountSettings({ requireSignatures: true, trustedKeys: [key] }, { canManage: false })
    cy.contains('Jane Doe').should('exist')
    cy.contains('aaaa bbbb cccc dddd').should('exist')
    cy.contains(key.publicKey).should('exist')
    cy.get('form').should('not.exist')
    cy.contains('button', 'Remove').should('not.exist')
  })

  it('adds a trusted key with its name', () => {
    const mocks = mountSettings({ requireSignatures: false, trustedKeys: [] })
    cy.contains('No trusted keys').should('exist')
    cy.contains('button', 'Add').should('be.disabled')
    cy.get('input').eq(0).type(' Jane Doe ')
    cy.get('input').eq(1).type(key.publicKey)
    cy.contains('button', 'Add')
      .click()
      .then(() => {
        expect(mocks.$axios.$post).to.have.been.calledWith('/api/plugins/signing/keys', { name: 'Jane Doe', publicKey: key.publicKey })
      })
    cy.get('@updated').should('have.been.calledOnce')
    cy.get('@toastSuccess').should('have.been.calledWith', 'Key added')
    cy.get('input').eq(0).should('have.value', '')
  })

  it('shows the server error when a key is refused, and keeps what was typed', () => {
    mountSettings({ requireSignatures: false, trustedKeys: [] }, { axios: { $post: cy.stub().rejects({ response: { data: 'Enter a public key' } }) } })
    cy.get('input').eq(0).type('Jane')
    cy.get('input').eq(1).type('nope')
    cy.contains('button', 'Add').click()
    cy.get('@toastError').should('have.been.calledWith', 'Enter a public key')
    cy.get('@updated').should('not.have.been.called')
    cy.get('input').eq(1).should('have.value', 'nope')
  })

  it('turns required signatures on', () => {
    const mocks = mountSettings({ requireSignatures: false, trustedKeys: [] })
    cy.get('button[role="checkbox"][aria-label="Require signatures"]')
      .first()
      .click()
      .then(() => {
        expect(mocks.$axios.$patch).to.have.been.calledWith('/api/plugins/signing', { requireSignatures: true })
      })
    cy.get('@updated').should('have.been.calledOnce')
  })

  it('asks before removing a key, and removes it by its key id', () => {
    const mocks = mountSettings({ requireSignatures: false, trustedKeys: [key] })
    cy.contains('button', 'Remove').click()
    cy.get('@commit')
      .should('have.been.calledOnce')
      .then((commit) => {
        const [mutation, prompt] = commit.firstCall.args
        expect(mutation).to.equal('globals/setConfirmPrompt')
        expect(prompt.message).to.equal('Stop trusting the key of "Jane Doe" (aaaa bbbb cccc dddd)? Installed plugins keep running.')
        prompt.callback(true)
        expect(mocks.$axios.$delete).to.have.been.calledWith('/api/plugins/signing/keys/aaaabbbbccccdddd')
      })
    cy.get('@toastSuccess').should('have.been.calledWith', 'Key removed')
  })
})
