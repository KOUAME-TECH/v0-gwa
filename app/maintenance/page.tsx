export const metadata = { title: "Maintenance — GWA", robots: { index: false } }

/** Page affichée quand le coupe-circuit « maintenance_mode » est allumé (099, D5). */
export default function MaintenancePage() {
  return (
    <main className="mx-auto flex min-h-[60vh] max-w-xl flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="text-2xl font-bold">GWA est en maintenance</h1>
      <p className="text-muted-foreground">
        Nous effectuons une intervention technique. Le service revient très vite. Merci de votre patience.
      </p>
    </main>
  )
}
