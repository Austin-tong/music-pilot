// api-enhanced 4.42.0 hardcodes proxy:false even on its startup key requests.
// undefined lets axios use HTTPS_PROXY / NO_PROXY; the explicit bridge override wins.
const proxy = `(() => {
      const raw = process.env.MUSICPILOT_BRIDGE_PROXY
      if (!raw) return undefined
      const url = new URL(raw)
      const auth = url.username || url.password
        ? { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) }
        : undefined
      return { host: url.hostname, port: url.port || undefined, protocol: url.protocol, auth }
    })()`

export const neteaseEdits = [
  ['util/request.js', '      settings.proxy = false\n    }', `      settings.proxy = ${proxy}\n    }`],
  ...['xeapi', 'neapi'].map(api => [`module/register_${api}key.js`, '    proxy: false,', `    proxy: ${proxy},`]),
]
