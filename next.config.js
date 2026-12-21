const { execSync } = require('child_process')

let buildId = 'dev'
try {
  buildId = execSync('git rev-parse --short HEAD').toString().trim()
} catch {}

/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    serverActions: {
      bodySizeLimit: '20mb',
    },
    serverComponentsExternalPackages: ['googleapis'],
  },
  env: {
    NEXT_PUBLIC_BUILD_ID: buildId,
  },
  // Inventory and Payroll (wages) now run on the office server. Their pages
  // here are closed and forward to the same path there. API routes are left
  // alone so anything still calling them keeps working.
  async redirects() {
    const server = 'https://server1.tailb66e4d.ts.net:8443/ksi'
    return [
      { source: '/inventory', destination: `${server}/inventory`, permanent: false },
      { source: '/inventory/:path*', destination: `${server}/inventory/:path*`, permanent: false },
      { source: '/payroll', destination: `${server}/payroll`, permanent: false },
      { source: '/payroll/:path*', destination: `${server}/payroll/:path*`, permanent: false },
    ]
  },
}

module.exports = nextConfig
