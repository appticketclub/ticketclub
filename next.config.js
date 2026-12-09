/** @type {import('next').NextConfig} */
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin();

const nextConfig = {
  eslint: {
    ignoreDuringBuilds: true,
  },
  async redirects() {
    return [
      {
        source: "/sales-tracker",
        destination: "/nakupy",
        permanent: false,
      },
    ];
  },
};

export default withNextIntl(nextConfig);
