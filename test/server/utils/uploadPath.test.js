const { expect } = require('chai')
const sinon = require('sinon')
const fs = require('../../../server/libs/fsExtra')
const uploadPath = require('../../../server/utils/uploadPath')

describe('uploadPath plugins-folder check error handling', () => {
  afterEach(() => {
    sinon.restore()
    delete global.MetadataPath
  })

  it('maps a permission error while resolving the upload path to a 403, not a raw 500', async () => {
    global.MetadataPath = '/metadata'
    // The plugins-folder check resolves real paths for every upload. A parent with no search
    // permission throws EACCES; without the fix that raw error becomes a 500 in the controller.
    sinon.stub(fs, 'realpath').rejects(Object.assign(new Error('permission denied'), { code: 'EACCES' }))

    let thrown = null
    try {
      await uploadPath.assertUploadDestination('/library', '/library/Author/Book', ['a.mp3'])
    } catch (error) {
      thrown = error
    }

    expect(thrown).to.be.instanceOf(uploadPath.UploadError)
    expect(thrown.statusCode).to.equal(403)
    expect(thrown.body).to.have.property('code', uploadPath.UPLOAD_ERROR_CODE.folderNotWritable)
  })

  it('maps an unresolvable path (symlink loop) to a 400 invalid-path error, not a raw 500', async () => {
    global.MetadataPath = '/metadata'
    sinon.stub(fs, 'realpath').rejects(Object.assign(new Error('too many symbolic links'), { code: 'ELOOP' }))

    let thrown = null
    try {
      await uploadPath.assertUploadDestination('/library', '/library/Author/Book', ['a.mp3'])
    } catch (error) {
      thrown = error
    }

    expect(thrown).to.be.instanceOf(uploadPath.UploadError)
    expect(thrown.statusCode).to.equal(400)
  })
})
