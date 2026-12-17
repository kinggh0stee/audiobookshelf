import ManualInstall from '@/components/plugins/ManualInstall.vue'
import Btn from '@/components/ui/Btn.vue'
import TextInput from '@/components/ui/TextInput.vue'
import TextInputWithLabel from '@/components/ui/TextInputWithLabel.vue'
import Strings from '@/strings/en-us.json'

describe('<PluginsManualInstall />', () => {
  const staged = { id: 'staged-1', pluginId: '6f1c2c8e-5f7e-4d55-9a37-0c6a3c1f9b10', name: 'Report', version: '1.0.0' }

  function mountInstall({ post, propsData = {} } = {}) {
    const listeners = { staged: cy.spy().as('staged'), loading: cy.spy().as('loading') }
    cy.mount(ManualInstall, {
      propsData,
      stubs: { 'ui-btn': Btn, 'ui-text-input': TextInput, 'ui-text-input-with-label': TextInputWithLabel },
      mocks: {
        $axios: { $post: post || cy.stub().as('post').resolves({ staged }) },
        $toast: { error: cy.spy().as('toastError') }
      },
      listeners
    })
  }

  it('checks a plugin from a link', () => {
    mountInstall()
    cy.contains(Strings.HeaderPluginInstallFromFile).should('exist')
    cy.contains('button', Strings.ButtonLoadPlugin).should('be.disabled')

    cy.get('input[type=text]').type(' https://example.com/report.zip ')
    cy.contains('button', Strings.ButtonLoadPlugin).should('not.be.disabled').click()
    cy.get('@post').should('have.been.calledOnceWith', '/api/plugins/install/url', { url: 'https://example.com/report.zip' })
    cy.get('@staged').should('have.been.calledOnceWith', staged)
    cy.get('@loading').should('have.been.calledWith', true)
    cy.get('@loading').should('have.been.calledWith', false)
    // The link is cleared once the plugin was checked
    cy.get('input[type=text]').should('have.value', '')
  })

  it('shows the error from the server and keeps the link', () => {
    const post = cy
      .stub()
      .as('post')
      .rejects({ response: { data: 'The link must start with http:// or https://' } })
    mountInstall({ post })
    cy.get('input[type=text]').type('ftp://example.com/report.zip{enter}')
    cy.get('@toastError').should('have.been.calledOnceWith', 'The link must start with http:// or https://')
    cy.get('@staged').should('not.have.been.called')
    cy.get('input[type=text]').should('have.value', 'ftp://example.com/report.zip')
  })

  it('uploads a zip file in the "file" field', () => {
    mountInstall()
    cy.get('[data-testid=plugin-zip-input]').should('have.attr', 'accept', '.zip,application/zip')
    cy.get('[data-testid=plugin-zip-input]').selectFile({ contents: Cypress.Buffer.from('PK'), fileName: 'report.zip', mimeType: 'application/zip' }, { force: true })
    cy.get('@post').should('have.been.calledOnce')
    cy.get('@post')
      .its('firstCall.args')
      .then(([path, form]) => {
        expect(path).to.equal('/api/plugins/install/upload')
        expect(form).to.be.instanceOf(FormData)
        expect(form.get('file').name).to.equal('report.zip')
      })
    cy.get('@staged').should('have.been.calledOnceWith', staged)
    // The same file can be chosen again
    cy.get('[data-testid=plugin-zip-input]').should('have.value', '')
  })

  it('does nothing while the page is busy', () => {
    mountInstall({ propsData: { disabled: true } })
    cy.contains('button', Strings.ButtonUploadPluginZip).should('be.disabled')
    cy.get('input[type=text]').should('be.disabled')
  })
})
