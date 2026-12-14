import type { NextConfig } from 'next';
import { createMDX } from 'fumadocs-mdx/next';

const withMDX = createMDX();

const nextConfig: NextConfig = {
  output: 'export',
  images: { unoptimized: true },
  reactStrictMode: true,
  trailingSlash: false,
  // Otherwise `next dev` writes an AGENTS.md into this app on every start.
  experimental: { agentUpgrade: false },
};

export default withMDX(nextConfig);
