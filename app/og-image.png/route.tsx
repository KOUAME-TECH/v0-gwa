import { ImageResponse } from "next/og"

// Image de partage 1200×630, générée au build (aucun fichier binaire à versionner).
export const dynamic = "force-static"

export function GET() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          padding: "0 100px",
          background: "#FAF8F4",
          borderLeft: "24px solid #1F5C2E",
          color: "#111827",
        }}
      >
        <div style={{ fontSize: 150, fontWeight: 700, color: "#1F5C2E" }}>GWA</div>
        <div style={{ fontSize: 52, marginTop: 10 }}>Marketplace agricole</div>
        <div style={{ fontSize: 34, marginTop: 30, color: "#4B5563" }}>
          Producteurs, coopératives et acheteurs
        </div>
        <div style={{ fontSize: 34, color: "#4B5563" }}>Paiement protégé · Côte d’Ivoire</div>
        <div style={{ fontSize: 30, marginTop: 40, color: "#B84A1E" }}>mygwa.org</div>
      </div>
    ),
    { width: 1200, height: 630 },
  )
}
