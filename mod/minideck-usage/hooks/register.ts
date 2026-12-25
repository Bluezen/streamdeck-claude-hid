import type { Register } from 'claude-code'

export const register: Register = on => {
  on('session.measure', async ($, e, next) => {
    const home = await $.env.get('HOME')
    if (home && e.rateLimits.length > 0) {
      // Read by actions/claude-quota.mjs. Renamed into place, so a reader never sees half a file.
      const dir = `${home}/.code-command-center/usage`
      const draft = `${dir}/.${crypto.randomUUID()}.tmp`
      await $.fs.write(draft, JSON.stringify({ writtenAt: Date.now(), limits: e.rateLimits }))
      await $.fs.rename(draft, `${dir}/minideck.json`)
    }
    return next(e)
  })
}
