const { expect } = require('chai')
const { parseHostPattern, isHostAllowed, getConnectTarget, normalizeHost } = require('../../../server/utils/pluginHost')

describe('pluginHost', () => {
  describe('parseHostPattern', () => {
    it('should parse hosts, ports, subdomain patterns and any host', () => {
      expect(parseHostPattern('api.example.com')).to.deep.equal({ anyHost: false, subdomains: false, host: 'api.example.com', port: null })
      expect(parseHostPattern('API.Example.com.:8443')).to.deep.equal({ anyHost: false, subdomains: false, host: 'api.example.com', port: 8443 })
      expect(parseHostPattern('*.example.com:443')).to.deep.equal({ anyHost: false, subdomains: true, host: 'example.com', port: 443 })
      expect(parseHostPattern('[::1]:8080')).to.deep.equal({ anyHost: false, subdomains: false, host: '::1', port: 8080 })
      expect(parseHostPattern('[::1]')).to.deep.equal({ anyHost: false, subdomains: false, host: '::1', port: null })
      expect(parseHostPattern('192.168.1.2:80')).to.deep.equal({ anyHost: false, subdomains: false, host: '192.168.1.2', port: 80 })
      expect(parseHostPattern('*')).to.deep.equal({ anyHost: true, subdomains: false, host: '', port: null })
      expect(parseHostPattern('*:443')).to.deep.equal({ anyHost: true, subdomains: false, host: '', port: 443 })
    })

    it('should return null for patterns that are not valid', () => {
      for (const pattern of ['', ':80', '[::1', '[::1]x', 'example.com:0', 'example.com:65536', 'example.com:abc', 'example.com:', null, 42]) {
        expect(parseHostPattern(pattern), String(pattern)).to.be.null
      }
    })
  })

  describe('isHostAllowed', () => {
    const patterns = ['api.example.com', '*.cdn.example.com:443', '[::1]:8080', 'localhost:3000'].map(parseHostPattern)

    it('should allow hosts that match a pattern', () => {
      expect(isHostAllowed(patterns, 'api.example.com', 443)).to.be.true
      expect(isHostAllowed(patterns, 'API.EXAMPLE.COM.', 80)).to.be.true
      expect(isHostAllowed(patterns, 'img.cdn.example.com', 443)).to.be.true
      expect(isHostAllowed(patterns, 'a.b.cdn.example.com', 443)).to.be.true
      expect(isHostAllowed(patterns, '::1', 8080)).to.be.true
      expect(isHostAllowed(patterns, '[::1]', 8080)).to.be.true
      expect(isHostAllowed(patterns, 'localhost', 3000)).to.be.true
    })

    it('should refuse other hosts and ports', () => {
      expect(isHostAllowed(patterns, 'example.com', 443)).to.be.false
      expect(isHostAllowed(patterns, 'api.example.com.evil.com', 443)).to.be.false
      expect(isHostAllowed(patterns, 'evilapi.example.com', 443)).to.be.false
      // A subdomain pattern does not match the domain itself
      expect(isHostAllowed(patterns, 'cdn.example.com', 443)).to.be.false
      expect(isHostAllowed(patterns, 'img.cdn.example.com', 80)).to.be.false
      expect(isHostAllowed(patterns, '::1', 8081)).to.be.false
      expect(isHostAllowed(patterns, '127.0.0.1', 3000)).to.be.false
      expect(isHostAllowed([], 'api.example.com', 443)).to.be.false
    })

    it('should allow any host with "*"', () => {
      expect(isHostAllowed([parseHostPattern('*')], '10.0.0.1', 22)).to.be.true
      expect(isHostAllowed([parseHostPattern('*:443')], 'example.com', 443)).to.be.true
      expect(isHostAllowed([parseHostPattern('*:443')], 'example.com', 80)).to.be.false
    })
  })

  describe('getConnectTarget', () => {
    it('should find where a socket connects from the arguments of socket.connect', () => {
      const net = require('net')
      const callback = () => {}
      // net.connect and http agents pass a pre-normalized [options, callback] array, marked by net
      expect(getConnectTarget([net._normalizeArgs([{ host: 'example.com', port: 443 }, callback])])).to.deep.equal({ host: 'example.com', port: 443 })
      expect(getConnectTarget([net._normalizeArgs([{ path: '/run/docker.sock' }])])).to.deep.equal({ path: '/run/docker.sock' })
      expect(getConnectTarget([{ host: '::1', port: '8080' }])).to.deep.equal({ host: '::1', port: 8080 })
      expect(getConnectTarget([{ port: 80 }, callback])).to.deep.equal({ host: 'localhost', port: 80 })
      expect(getConnectTarget([8080, 'example.com', callback])).to.deep.equal({ host: 'example.com', port: 8080 })
      expect(getConnectTarget(['8080'])).to.deep.equal({ host: 'localhost', port: 8080 })
      expect(getConnectTarget(['/tmp/socket'])).to.deep.equal({ path: '/tmp/socket' })
      expect(getConnectTarget(['\\\\.\\pipe\\name'])).to.deep.equal({ path: '\\\\.\\pipe\\name' })
    })

    it('should read the real target from an array that net did not normalize (allowlist bypass)', () => {
      const net = require('net')
      // net.connect/http agents pass a pre-normalized [options, callback] array: element 0 is the options
      expect(getConnectTarget([net._normalizeArgs([{ host: 'example.com', port: 80 }, () => {}])])).to.deep.equal({ host: 'example.com', port: 80 })
      // A plain array is used by net as the options object itself, so host/port come from its own properties,
      // not from element 0. The guard must read the same place or it checks a decoy and dials elsewhere.
      const args = [{ host: 'api.example.com', port: 443 }]
      args.host = '127.0.0.1'
      args.port = 9229
      expect(getConnectTarget([args])).to.deep.equal({ host: '127.0.0.1', port: 9229 })
      const pathArgs = [{ host: 'api.example.com', port: 443 }]
      pathArgs.path = '/var/run/docker.sock'
      expect(getConnectTarget([pathArgs])).to.deep.equal({ path: '/var/run/docker.sock' })
    })
  })

  describe('normalizeHost', () => {
    it('should lower case hosts and remove IPv6 brackets and a trailing dot', () => {
      expect(normalizeHost(' Example.COM. ')).to.equal('example.com')
      expect(normalizeHost('[::1]')).to.equal('::1')
    })
  })
})
