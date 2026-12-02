import { withSentryConfig } from '@sentry/nextjs/config'
import { PRIVATE_ROUTE_PREFIXES } from './lib/routes/private-prefixes.mjs'

export const PRIVATE_NO_STORE = "private, no-store"
export const PRIVATE_NO_STORE_PREFIXES = PRIVATE_ROUTE_PREFIXES

const securityHeaders = [
  { key: 'X-DNS-Prefetch-Control', value: 'on' },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-XSS-Protection', value: '1; mode=block' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(self), microphone=(self), geolocation=(self), payment=(self)' },
  {
    key: 'Content-Security-Policy',
    value: [
      "default-src 'self'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'self'",
      "object-src 'none'",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob: https:",
      "font-src 'self' data:",
      "style-src 'self' 'unsafe-inline' https://onesignal.com https://cdn.onesignal.com",
      // 'unsafe-inline' conservé (script et style), volontairement : un nonce impose un rendu
      // dynamique de CHAQUE page (fin du cache 60 s de /marketplace et /produit, incompatible avec
      // inlineCss et la PR perf), le SRI ne couvre pas les scripts inline de Next, et OneSignal
      // injecte du style en ligne. 'unsafe-eval' reste interdit. Voir docs/csp-decision.md.
      "script-src 'self' 'unsafe-inline' https://cdn.onesignal.com https://onesignal.com https://api.onesignal.com",
      // connect-src : uniquement ce que le NAVIGATEUR appelle (Supabase, OneSignal, Sentry).
      // Météo, géocodage, LLM, Upstash et GeniusPay sont appelés côté serveur ; le paiement
      // GeniusPay est une redirection de page (window.location), pas un fetch/iframe.
      "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://onesignal.com https://*.onesignal.com https://api.onesignal.com https://*.sentry.io https://*.ingest.sentry.io",
      "frame-src 'self' https://www.openstreetmap.org",
      "worker-src 'self' blob:",
      "manifest-src 'self'",
      "upgrade-insecure-requests",
    ].join('; '),
  },
]

const nextConfig = {
  typescript: {
    ignoreBuildErrors: false,
  },
  images: {
    formats: ["image/avif", "image/webp"],
    minimumCacheTTL: 86400,
    // 60 : cartes et avatars du fil (compressés) ; 75 : valeur par défaut de next/image.
    qualities: [60, 75],
    deviceSizes: [640, 750, 828, 1080, 1200],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
    remotePatterns: [
      {
        protocol: "https",
        hostname: "frorfexbcyfbydkiwxqv.supabase.co",
        pathname: "/storage/v1/object/public/**",
      },
    ],
  },
  poweredByHeader: false,
  compress: true,
  experimental: {
    optimizePackageImports: ["lucide-react", "date-fns"],
    optimizeCss: true,
    // 404 légère (app/global-not-found.tsx), sans le shell du layout racine.
    globalNotFound: true,
    // Le même CSS, écrit dans la page, pour ne plus attendre un fichier séparé.
    inlineCss: true,
  },
  headers: async () => [
    { source: "/(.*)", headers: securityHeaders },
    {
      source: "/sw.js",
      headers: [
        { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
        { key: "Service-Worker-Allowed", value: "/" },
      ],
    },
    {
      source: "/OneSignalSDKWorker.js",
      headers: [
        { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
        { key: "Service-Worker-Allowed", value: "/" },
      ],
    },
    {
      source: "/OneSignalSDKUpdaterWorker.js",
      headers: [
        { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
        { key: "Service-Worker-Allowed", value: "/" },
      ],
    },
    {
      source: "/gwa-sw-core.js",
      headers: [
        { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
      ],
    },
    {
      source: "/manifest.json",
      headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
    },
    // Pages privées ou liées à une session : jamais en cache partagé (CDN).
    // /favoris et /auth/login sont prérendues statiques (pages "use client"
    // sans donnée serveur) : Next leur pose sinon s-maxage=31536000.
    ...PRIVATE_NO_STORE_PREFIXES.flatMap((p) => [
      { source: p, headers: [{ key: "Cache-Control", value: PRIVATE_NO_STORE }] },
      { source: `${p}/:path*`, headers: [{ key: "Cache-Control", value: PRIVATE_NO_STORE }] },
    ]),
  ],
  /** Alias legacy — une seule source de vérité pour les redirections */
  redirects: async () => [
    // Alias legacy
    { source: '/profile', destination: '/profil', permanent: true },
    { source: '/artisans', destination: '/agriculture', permanent: true },
    { source: '/artisans/:path*', destination: '/agriculture', permanent: true },
    { source: '/dashboard/artisan', destination: '/dashboard/farmer', permanent: true },
    { source: '/agriculture/produit/:id', destination: '/produit/:id', permanent: true },
    { source: '/marketplace/product/:id', destination: '/produit/:id', permanent: true },
    { source: '/auth/sign-up', destination: '/auth/signup', permanent: true },
    { source: '/auth/sign-up/:path*', destination: '/auth/signup', permanent: true },
    // Liens cassés / alias legacy → pages réelles
    { source: '/legal/terms', destination: '/conditions', permanent: true },
    { source: '/legal/privacy', destination: '/confidentialite', permanent: true },
    { source: '/legal/:path*', destination: '/conditions', permanent: false },
    { source: '/feed', destination: '/', permanent: false },
    // Hors scope bêta F1–F6 (soft-lock) — pages conservées mais inaccessibles
    { source: '/formations', destination: '/', permanent: false },
    { source: '/formations/:path*', destination: '/', permanent: false },
    { source: '/learning', destination: '/', permanent: false },
    { source: '/learning/:path*', destination: '/', permanent: false },
    { source: '/dashboard/student', destination: '/dashboard', permanent: false },
    { source: '/b2b', destination: '/marketplace', permanent: false },
    { source: '/business', destination: '/agriculture', permanent: false },
    { source: '/dashboard/business', destination: '/dashboard/farmer', permanent: false },
    { source: '/network', destination: '/messages', permanent: false },
    { source: '/network/profile/:id', destination: '/profil/:id', permanent: false },
    { source: '/communaute', destination: '/messages', permanent: false },
    { source: '/communaute/:path*', destination: '/messages', permanent: false },
    { source: '/agriculture/producteurs', destination: '/recherche', permanent: false },
    { source: '/agriculture/acheteurs', destination: '/marketplace', permanent: false },
  ],
}

export default withSentryConfig(nextConfig, {
  silent: true,
  org: 'gwa-platform',
  project: 'gwa-web',
  hideSourceMaps: true,
  widenClientFileUpload: true,
  webpack: {
    treeshake: {
      removeDebugLogging: true,
    },
  },
})
