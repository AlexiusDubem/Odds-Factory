import cronMonitorHandler from '../../api/cron/monitor.ts'

export const config = {
  schedule: '0 23 * * *',
}

export default async function handler() {
  const req = {
    method: 'GET',
    headers: process.env.CRON_SECRET
      ? { authorization: `Bearer ${process.env.CRON_SECRET}` }
      : {},
    query: {},
    body: {},
  }
  let statusCode = 200
  let result = null
  const res = {
    status(c) { statusCode = c; return this },
    setHeader() {},
    json(d) { result = d; return this },
  }
  await cronMonitorHandler(req, res)
  return Response.json({ statusCode, result })
}
