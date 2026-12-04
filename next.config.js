/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: 'export',
  images: {
    unoptimized: true,
  },
};

// NEXT_PUBLIC_* values are inlined into the static export at build time. If the
// API URL is missing here, the deployed bundle can never talk to Render no
// matter what is configured in the hosting dashboard afterwards.
if (!(process.env.NEXT_PUBLIC_API_URL || '').trim()) {
  console.warn(
    '[config] NEXT_PUBLIC_API_URL is not set for this build: the exported frontend ' +
      'will always show "API/Database Offline". Set it to the Render API URL before `next build`.'
  );
}

module.exports = nextConfig;
