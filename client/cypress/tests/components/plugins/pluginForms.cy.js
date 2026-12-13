import { getFormDefaults, getPluginStrings, translate, translateExtension, translateFormFields } from '@/plugins/pluginForms'

describe('pluginForms', () => {
  const localization = {
    de: { LabelUrl: 'Adresse', LabelSend: 'Senden', MessageSend: 'Wirklich senden?' },
    'de-at': { LabelSend: 'Schicken' }
  }

  it('falls back from a regional language to the base language', () => {
    expect(getPluginStrings(localization, 'de-AT')).to.deep.equal({ LabelUrl: 'Adresse', LabelSend: 'Schicken', MessageSend: 'Wirklich senden?' })
    expect(getPluginStrings(localization, 'de')).to.deep.equal(localization.de)
    expect(getPluginStrings(localization, 'fr')).to.deep.equal({})
    expect(getPluginStrings(null, 'de')).to.deep.equal({})
  })

  it('only uses translations the plugin has', () => {
    const strings = getPluginStrings(localization, 'de')
    expect(translate(strings, 'LabelUrl', 'URL')).to.equal('Adresse')
    expect(translate(strings, 'LabelMissing', 'Missing')).to.equal('Missing')
    expect(translate(strings, undefined, 'No key')).to.equal('No key')
    // Keys that exist on every object are not translations
    expect(translate(strings, 'constructor', 'Constructor')).to.equal('Constructor')
    expect(getPluginStrings(localization, 'constructor')).to.deep.equal({})
  })

  it('translates form fields and extensions without changing them', () => {
    const strings = getPluginStrings(localization, 'de')
    const formFields = [
      { name: 'url', type: 'text', label: 'URL', labelKey: 'LabelUrl', description: null, placeholder: 'https://' },
      { name: 'mode', type: 'select', label: 'Mode', options: [{ value: 'send', label: 'Send', labelKey: 'LabelSend' }] }
    ]
    const translated = translateFormFields(formFields, strings)
    expect(translated[0]).to.include({ label: 'Adresse', description: null, placeholder: 'https://' })
    expect(translated[1].options[0]).to.deep.equal({ value: 'send', label: 'Senden', labelKey: 'LabelSend' })
    expect(formFields[0].label).to.equal('URL')

    const extension = { name: 'send', label: 'Send', labelKey: 'LabelSend', prompt: { message: 'Send it?', messageKey: 'MessageSend', formFields } }
    const translatedExtension = translateExtension(extension, strings)
    expect(translatedExtension.label).to.equal('Senden')
    expect(translatedExtension.prompt.message).to.equal('Wirklich senden?')
    expect(translatedExtension.prompt.formFields[0].label).to.equal('Adresse')
    expect(translateExtension({ name: 'plain', label: 'Plain' }, strings)).to.deep.equal({ name: 'plain', label: 'Plain' })
  })

  it('builds default values, skipping sections and copying list defaults', () => {
    const tagsDefault = ['a']
    const formFields = [
      { type: 'section', label: 'Section' },
      { name: 'tags', type: 'tags', label: 'Tags', default: tagsDefault },
      { name: 'count', type: 'number', label: 'Count' },
      { name: 'picks', type: 'select', multiple: true, label: 'Picks', options: [] },
      { name: 'on', type: 'checkbox', label: 'On' },
      { name: 'text', type: 'text', label: 'Text' }
    ]
    const values = getFormDefaults(formFields)
    expect(values).to.deep.equal({ tags: ['a'], count: null, picks: [], on: false, text: '' })
    values.tags.push('b')
    expect(tagsDefault).to.deep.equal(['a'])
  })
})
