import type { Metadata, Viewport } from "next"
import localFont from "next/font/local"
import { DM_Sans, Fraunces } from "next/font/google"
import { Analytics } from "@vercel/analytics/next"
import { OneSignalProvider } from "@/components/pwa/onesignal-provider"
import { ServiceWorkerRegister } from "@/components/pwa/service-worker-register"
import { AppShell } from "@/components/layout/app-shell"
import { I18nProvider } from "@/components/i18n/i18n-provider"
import { OG_IMAGE, SITE_DESCRIPTION, SITE_NAME, SITE_TAGLINE, SITE_URL } from "@/lib/seo/site"
import "./globals.css"

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  // Chaque page fixe son titre court ; le gabarit ajoute « · GWA ».
  title: {
    default: `${SITE_NAME} — ${SITE_TAGLINE}`,
    template: `%s · ${SITE_NAME}`,
  },
  description: SITE_DESCRIPTION,
  applicationName: SITE_NAME,
  openGraph: {
    type: "website",
    siteName: SITE_NAME,
    locale: "fr_CI",
    alternateLocale: ["en"],
    title: `${SITE_NAME} — ${SITE_TAGLINE}`,
    description: SITE_DESCRIPTION,
    images: [OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: `${SITE_NAME} — ${SITE_TAGLINE}`,
    description: SITE_DESCRIPTION,
    images: [OG_IMAGE.url],
  },
  manifest: "/manifest.json",
  // Icônes explicites : évite la requête /favicon.ico (404) sur chaque page.
  icons: {
    icon: [
      { url: "/icon.svg", type: "image/svg+xml" },
      { url: "/icon-32.png", sizes: "32x32", type: "image/png" },
    ],
    apple: "/apple-icon.png",
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "GWA",
  },
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  userScalable: true,
  viewportFit: "cover",
  themeColor: "#1F5C2E",
}

const outfit = localFont({
  src: "../public/fonts/outfit-latin-wght-normal.woff2",
  display: "swap",
  preload: false,
  variable: "--font-outfit",
  weight: "100 900",
})

/**
 * Charte Harmattan Signal : Fraunces (titres) et DM Sans (texte), en tokens
 * ADDITIFS. Rien ne change par défaut (Outfit reste la police du site) : les
 * classes font-harmattan-display / font-harmattan-sans ou data-typo="harmattan"
 * les activent. preload: false, donc aucun téléchargement tant qu'elles ne
 * sont pas utilisées.
 */
const fraunces = Fraunces({
  subsets: ["latin"],
  display: "swap",
  preload: false,
  variable: "--font-fraunces",
})

const dmSans = DM_Sans({
  subsets: ["latin"],
  display: "swap",
  preload: false,
  variable: "--font-dm-sans",
})

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="fr" className={`${outfit.variable} ${fraunces.variable} ${dmSans.variable}`}>
      <head>
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <link rel="preconnect" href="https://frorfexbcyfbydkiwxqv.supabase.co" />
        <link rel="dns-prefetch" href="https://cdn.onesignal.com" />
      </head>
      <body className="font-sans antialiased min-h-dvh bg-background text-foreground">
        <I18nProvider>
          <OneSignalProvider>
            <ServiceWorkerRegister />
            <AppShell>{children}</AppShell>
            <Analytics />
          </OneSignalProvider>
        </I18nProvider>
      </body>
    </html>
  )
}
