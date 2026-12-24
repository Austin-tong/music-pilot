// simple-music at 784a45c: search must use the existing authorized account Cookie;
// if the legacy endpoint is unavailable, it must not mask the primary result.
export const qqEdits = [
  ['server/lib/qq-client.ts', `    const json = rec(await qqMusicRequest(cookie, payload))
    const block = rec(json[module])
    const code = Number(json.code || 0) || Number(block.code || 0)
    if (code === 0 && json[module]) return block`, `    const json = rec(await qqMusicRequest(cookie, payload, { cookie: true }))
    const block = rec(json[module])
    const code = Number(json.code || 0) || Number(block.code || 0)
    if (code === 0 && json[module]) return block`],
  ['server/lib/qq-client.ts', `  if (mode === 'song' && Date.now() < qqSearchThrottledUntil) {
    list = await requestLegacyQQSongSearch(kw, num)
  } else {`, `  if (mode === 'song' && Date.now() < qqSearchThrottledUntil) {
    try {
      list = await requestLegacyQQSongSearch(kw, num)
    } catch {
      const block = await requestQQSearch(cookie, kw, 0, num, 0)
      list = arr(rec(rec(rec(block.data).body).song).list)
    }
  } else {`],
  ['server/lib/qq-client.ts', `      list = await requestLegacyQQSongSearch(kw, num)
    }
  }
  const mapped = list`, `      try {
        list = await requestLegacyQQSongSearch(kw, num)
      } catch {
        throw error
      }
    }
  }
  const mapped = list`],
]
