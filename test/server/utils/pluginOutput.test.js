const { expect } = require('chai')
const sinon = require('sinon')
const { PassThrough } = require('stream')

const { readLines, LogLimiter, MAX_LINE_LENGTH } = require('../../../server/utils/pluginOutput')
const { createMessageReader } = require('../../../server/utils/pluginProcess')

describe('pluginOutput', () => {
  describe('readLines', () => {
    /** @param {(string|Buffer)[]} chunks */
    const linesOf = async (chunks) => {
      const stream = new PassThrough()
      const lines = []
      readLines(stream, (line) => lines.push(line))
      for (const chunk of chunks) stream.write(chunk)
      stream.end()
      await new Promise((resolve) => stream.on('end', resolve))
      return lines
    }

    it('should split chunks into lines, without empty lines', async () => {
      const euro = Buffer.from('€')
      expect(await linesOf(['one\ntw', 'o\r', '\n\n  \nthree ', euro.subarray(0, 1), euro.subarray(1), '\nlast'])).to.deep.equal(['one', 'two', 'three €', 'last'])
    })

    it('should cut a line that never ends, and go on with the next one', async () => {
      const lines = await linesOf([...Array.from({ length: 50 }, () => 'a'.repeat(1000)), 'b\nnext\n'])
      expect(lines).to.deep.equal(['a'.repeat(MAX_LINE_LENGTH), 'next'])
    })
  })

  describe('LogLimiter', () => {
    let clock
    let log
    beforeEach(() => {
      clock = sinon.useFakeTimers()
      log = sinon.spy()
    })
    afterEach(() => clock.restore())

    it('should leave out lines over the limit, say so, and start again in the next window', () => {
      const limiter = new LogLimiter(log, { windowMs: 1000, maxLines: 3 })
      for (let i = 0; i < 10; i++) limiter.write('info', `line ${i}`)
      expect(log.args.map((args) => args[1])).to.deep.equal(['line 0', 'line 1', 'line 2', 'it is logging too much, so the rest is left out for now'])

      clock.tick(1000)
      expect(log.lastCall.args).to.deep.equal(['warn', '7 log line(s) were left out because it logged too much', 'server'])
      limiter.write('error', 'again')
      expect(log.lastCall.args.slice(0, 2)).to.deep.equal(['error', 'again'])
      clock.tick(1000)
      expect(log.callCount).to.equal(6)
    })

    it('should limit how much is logged, not only the number of lines', () => {
      const limiter = new LogLimiter(log, { maxCharacters: MAX_LINE_LENGTH * 2 })
      for (let i = 0; i < 5; i++) limiter.write('info', 'x'.repeat(MAX_LINE_LENGTH * 3))
      expect(log.args.filter((args) => args[0] === 'info').map((args) => args[1].length)).to.deep.equal([MAX_LINE_LENGTH, MAX_LINE_LENGTH])
    })
  })

  describe('createMessageReader', () => {
    const frame = (text) => {
      const body = Buffer.from(text)
      const header = Buffer.alloc(4)
      header.writeUInt32BE(body.length)
      return Buffer.concat([header, body])
    }

    it('should read messages however they are cut into chunks', () => {
      const bytes = Buffer.concat([frame('{"a":1}'), frame('"€"'), frame('[2]')])
      for (const size of [1, 2, 5, 7, bytes.length]) {
        const messages = []
        const read = createMessageReader((message) => messages.push(message), expect.fail)
        for (let i = 0; i < bytes.length; i += size) read(bytes.subarray(i, i + size))
        expect(messages, `chunks of ${size}`).to.deep.equal([{ a: 1 }, '€', [2]])
      }
    })

    it('should stop at a message that is too big, empty or not JSON', () => {
      const tooBig = Buffer.alloc(4)
      tooBig.writeUInt32BE(0xffffffff)
      for (const bad of [tooBig, frame(''), frame('{ not json')]) {
        const onMessage = sinon.spy()
        const onError = sinon.spy()
        const read = createMessageReader(onMessage, onError)
        read(Buffer.concat([frame('1'), bad, frame('2')]))
        read(frame('3'))
        expect(onMessage.args).to.deep.equal([[1]])
        expect(onError.callCount).to.equal(1)
      }
    })
  })
})
