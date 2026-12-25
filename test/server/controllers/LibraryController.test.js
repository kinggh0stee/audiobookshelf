const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const LibraryController = require('../../../server/controllers/LibraryController')
const zipHelpers = require('../../../server/utils/zipHelpers')
const Logger = require('../../../server/Logger')

describe('LibraryController.downloadMultiple', () => {
  let library
  let libraryFolder
  let allowedItemId
  let explicitItemId
  let taggedItemId
  let restrictedUser
  let libraryRecord

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    libraryFolder = await Database.libraryFolderModel.create({ path: '/test-lib', libraryId: library.id })
    libraryRecord = await Database.libraryModel.findByIdWithFolders(library.id)

    const allowedBook = await Database.bookModel.create({
      title: 'Allowed Book',
      explicit: false,
      audioFiles: [],
      tags: ['allowed-tag'],
      narrators: [],
      genres: [],
      chapters: []
    })
    const allowedItem = await Database.libraryItemModel.create({
      path: '/test-lib/allowed',
      isFile: false,
      libraryFiles: [],
      mediaId: allowedBook.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    allowedItemId = allowedItem.id

    const explicitBook = await Database.bookModel.create({
      title: 'Explicit Book',
      explicit: true,
      audioFiles: [],
      tags: [],
      narrators: [],
      genres: [],
      chapters: []
    })
    const explicitItem = await Database.libraryItemModel.create({
      path: '/test-lib/explicit',
      isFile: false,
      libraryFiles: [],
      mediaId: explicitBook.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    explicitItemId = explicitItem.id

    const taggedBook = await Database.bookModel.create({
      title: 'Tagged Book',
      explicit: false,
      audioFiles: [],
      tags: ['restricted-tag'],
      narrators: [],
      genres: [],
      chapters: []
    })
    const taggedItem = await Database.libraryItemModel.create({
      path: '/test-lib/tagged',
      isFile: false,
      libraryFiles: [],
      mediaId: taggedBook.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    taggedItemId = taggedItem.id

    const permissions = Database.userModel.getDefaultPermissionsForUserType('user')
    permissions.download = true
    permissions.accessExplicitContent = false
    permissions.accessAllLibraries = false
    permissions.accessAllTags = false
    permissions.librariesAccessible = [library.id]
    permissions.itemTagsSelected = ['allowed-tag']
    permissions.selectedTagsNotAccessible = false

    restrictedUser = await Database.userModel.create({
      username: 'restricted',
      pash: 'hash',
      token: 'token',
      type: 'user',
      isActive: true,
      permissions,
      bookmarks: [],
      extraData: {}
    })

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
    sinon.stub(zipHelpers, 'zipDirectoriesPipe').resolves()
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  function makeReq(ids) {
    return {
      query: { ids: ids.join(',') },
      user: restrictedUser,
      library: libraryRecord
    }
  }

  function makeRes() {
    return {
      sendStatus: sinon.spy(),
      status: sinon.stub().returnsThis(),
      send: sinon.spy()
    }
  }

  it('returns 403 for bulk download of an explicit item', async () => {
    const req = makeReq([explicitItemId])
    const res = makeRes()

    await LibraryController.downloadMultiple(req, res)

    expect(res.sendStatus.calledWith(403)).to.be.true
    expect(zipHelpers.zipDirectoriesPipe.called).to.be.false
  })

  it('returns 403 for bulk download of a tag-restricted item', async () => {
    const req = makeReq([taggedItemId])
    const res = makeRes()

    await LibraryController.downloadMultiple(req, res)

    expect(res.sendStatus.calledWith(403)).to.be.true
    expect(zipHelpers.zipDirectoriesPipe.called).to.be.false
  })

  it('returns 403 when bulk download includes both allowed and forbidden items', async () => {
    const req = makeReq([allowedItemId, explicitItemId])
    const res = makeRes()

    await LibraryController.downloadMultiple(req, res)

    expect(res.sendStatus.calledWith(403)).to.be.true
    expect(zipHelpers.zipDirectoriesPipe.called).to.be.false
  })

  it('starts zip download for allowed items only', async () => {
    const req = makeReq([allowedItemId])
    const res = makeRes()

    await LibraryController.downloadMultiple(req, res)

    expect(res.sendStatus.called).to.be.false
    expect(zipHelpers.zipDirectoriesPipe.calledOnce).to.be.true
    const pathObjects = zipHelpers.zipDirectoriesPipe.firstCall.args[0]
    expect(pathObjects).to.have.length(1)
    expect(pathObjects[0].path).to.equal('/test-lib/allowed')
  })
})

describe('LibraryController library folder validation', () => {
  const Path = require('path')
  const os = require('os')
  const fsp = require('fs/promises')
  const uploadPath = require('../../../server/utils/uploadPath')
  const PluginManager = require('../../../server/managers/PluginManager')
  let metadataDir
  let configDir
  let adminUser

  const makeRes = () => ({ sendStatus: sinon.spy(), status: sinon.stub().returnsThis(), send: sinon.spy(), json: sinon.spy() })

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    metadataDir = await fsp.realpath(await fsp.mkdtemp(Path.join(os.tmpdir(), 'abs-meta-')))
    configDir = await fsp.realpath(await fsp.mkdtemp(Path.join(os.tmpdir(), 'abs-config-')))
    global.MetadataPath = metadataDir
    global.ConfigPath = configDir
    adminUser = { isAdminOrUp: true, username: 'admin' }
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
    sinon.stub(Logger, 'debug')
  })

  afterEach(async () => {
    sinon.restore()
    PluginManager.enabled = false
    delete global.MetadataPath
    delete global.ConfigPath
    await fsp.rm(metadataDir, { recursive: true, force: true })
    await fsp.rm(configDir, { recursive: true, force: true })
    await Database.sequelize.close()
  })

  it('isProtectedServerFolder flags the config, metadata and plugins folders, not an ordinary one', async () => {
    expect(await uploadPath.isProtectedServerFolder(metadataDir)).to.be.true
    expect(await uploadPath.isProtectedServerFolder(Path.join(metadataDir, 'books'))).to.be.true
    expect(await uploadPath.isProtectedServerFolder(Path.join(metadataDir, 'plugins', 'x'))).to.be.true
    expect(await uploadPath.isProtectedServerFolder(configDir)).to.be.true
    // A folder that would contain the metadata folder is refused too
    expect(await uploadPath.isProtectedServerFolder(Path.dirname(metadataDir))).to.be.true
    // A sibling folder is fine
    expect(await uploadPath.isProtectedServerFolder(Path.join(os.tmpdir(), 'abs-ordinary-library'))).to.be.false
  })

  it('create refuses a library folder inside the metadata folder when plugins are enabled', async () => {
    PluginManager.enabled = true
    const res = makeRes()
    await LibraryController.create({ user: adminUser, body: { name: 'New', folders: [{ path: Path.join(metadataDir, 'books') }] } }, res)
    expect(res.status.calledWith(400)).to.be.true
    expect(res.send.firstCall.args[0]).to.equal(uploadPath.PROTECTED_LIBRARY_FOLDER_MESSAGE)
  })

  it('update refuses adding a library folder inside the config folder when plugins are enabled', async () => {
    PluginManager.enabled = true
    const library = await Database.libraryModel.create({ name: 'L', mediaType: 'book' })
    const libraryRecord = await Database.libraryModel.findByIdWithFolders(library.id)
    const res = makeRes()
    await LibraryController.update({ user: adminUser, library: libraryRecord, body: { folders: [{ path: Path.join(configDir, 'sneaky') }] } }, res)
    expect(res.status.calledWith(400)).to.be.true
    expect(res.send.firstCall.args[0]).to.equal(uploadPath.PROTECTED_LIBRARY_FOLDER_MESSAGE)
  })

  it('only accepts a plugin metadata provider for libraries of its media type', async () => {
    const provider = 'plugin-0f5c2a4e-3b1d-4c55-9a77-6a0d8f1c2b3e-catalog'
    sinon.stub(PluginManager, 'getMetadataProvider').callsFake((slug) => (slug === provider ? { provider: { name: 'catalog', mediaType: 'book' } } : null))
    const update = async (mediaType, body) => {
      const library = await Database.libraryModel.create({ name: 'L', mediaType, provider: 'google' })
      const res = { ...makeRes(), json: sinon.spy() }
      await LibraryController.update({ user: adminUser, library: await Database.libraryModel.findByIdWithFolders(library.id), body }, res)
      return [res.status.calledWith(400), (await Database.libraryModel.findByPk(library.id)).provider]
    }
    expect(await update('book', { provider })).to.deep.equal([false, provider])
    expect(await update('podcast', { provider })).to.deep.equal([true, 'google'])
    expect(await update('book', { provider: `${provider}-gone` })).to.deep.equal([true, 'google'])

    const res = makeRes()
    await LibraryController.create({ user: adminUser, body: { name: 'New', mediaType: 'podcast', provider, folders: [{ path: Path.join(os.tmpdir(), 'abs-ordinary-library') }] } }, res)
    expect(res.send.firstCall.args[0]).to.match(/provider is not available for this library/)
  })

  it('create does not apply the folder restriction when plugins are off', async () => {
    PluginManager.enabled = false
    // Stub the side effects of a successful create so no real file watcher or socket is left running
    const Watcher = require('../../../server/Watcher')
    const SocketAuthority = require('../../../server/SocketAuthority')
    sinon.stub(Watcher, 'addLibrary')
    sinon.stub(SocketAuthority, 'emitter')
    const guardSpy = sinon.spy(uploadPath, 'isProtectedServerFolder')
    const res = makeRes()
    await LibraryController.create({ user: adminUser, body: { name: 'New', folders: [{ path: Path.join(metadataDir, 'books') }] } }, res)
    // The guard is skipped entirely when plugins are off, so default installs are unaffected
    expect(guardSpy.called).to.be.false
    expect(res.send.calledWith(uploadPath.PROTECTED_LIBRARY_FOLDER_MESSAGE)).to.be.false
  })
})
