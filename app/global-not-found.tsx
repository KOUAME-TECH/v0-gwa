import type { Metadata } from "next"

// Page 404 légère : elle contourne le layout racine (shell, OneSignal, Sentry, CSS inline).
// Peu de HTML, aucun JavaScript : la réponse reste très en dessous de 20 Ko.
export const metadata: Metadata = {
  title: "Page introuvable · GWA",
  robots: { index: false, follow: false },
}

export default function GlobalNotFound() {
  return (
    <html lang="fr">
      <body
        style={{
          margin: 0,
          minHeight: "100dvh",
          display: "grid",
          placeItems: "center",
          padding: "1.5rem",
          background: "#FAF8F4",
          color: "#111827",
          fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
          textAlign: "center",
        }}
      >
        <main>
          <p style={{ margin: 0, fontSize: "3rem", fontWeight: 700, color: "#1F5C2E" }}>404</p>
          <h1 style={{ margin: "0.5rem 0", fontSize: "1.5rem" }}>Page introuvable</h1>
          <p style={{ margin: "0 0 1.5rem", color: "#4B5563" }}>
            Cette page n’existe pas ou a été déplacée. / This page does not exist.
          </p>
          {/* Lien natif voulu : page sans JavaScript, hors du layout racine. */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a
            href="/"
            style={{
              display: "inline-flex",
              minHeight: "44px",
              alignItems: "center",
              padding: "0 1.5rem",
              borderRadius: "9999px",
              background: "#1F5C2E",
              color: "#fff",
              fontWeight: 600,
              textDecoration: "none",
            }}
          >
            Retour à l’accueil
          </a>
        </main>
      </body>
    </html>
  )
}
