/**
 * Socle i18n FR/EN (base) : un dictionnaire plat, le français par défaut.
 * Seuls les écrans publics les plus vus sont traduits (accueil, aide,
 * navigation, hors ligne). Une clé absente en anglais retombe sur le français.
 */
export const LOCALES = ["fr", "en"] as const
export type Locale = (typeof LOCALES)[number]
export const DEFAULT_LOCALE: Locale = "fr"
/** Cookie (lisible côté serveur plus tard) et clé localStorage. */
export const LOCALE_COOKIE = "gwa_lang"

const fr = {
  "lang.label": "Langue",
  "lang.fr": "Français",
  "lang.en": "English",
  "nav.home": "Accueil",
  "nav.shop": "Boutique",
  "nav.publish": "Publier",
  "nav.explore": "Explorer",
  "nav.messages": "Messages",
  "nav.profile": "Profil",
  "nav.login": "Connexion",
  "home.h1": "Fil GWA : produits agricoles et nouvelles des producteurs",
  "home.tab.all": "Pour vous",
  "home.tab.following": "Suivis",
  "home.tab.products": "Produits",
  "home.tab.posts": "Pubs",
  "home.tab.postsLong": "Publications",
  "home.buy": "Acheter",
  "home.buyAria": "Acheter {name}",
  "home.categories": "Catégories",
  "aide.kicker": "Aide GWA",
  "aide.h1": "Besoin d’un coup de main ?",
  "aide.intro": "Réponses courtes. Ou parle à Yelly / WhatsApp.",
  "aide.whatsappText": "Bonjour GWA, j’ai besoin d’aide.",
  "aide.backProfile": "Retour profil",
  "aide.contact": "Contact",
  "aide.q1": "C’est quoi l’argent protégé ?",
  "aide.a1": "Tu paies, l’argent est gardé jusqu’à ce que tu confirmes la réception. Puis le vendeur est payé.",
  "aide.q2": "Comment vendre ?",
  "aide.a2": "Publier → nom, prix, photos, ville. Les acheteurs te trouvent dans Boutique.",
  "aide.q3": "C’est quoi le score de confiance ?",
  "aide.a3": "Le SCG montre ta fiabilité, sur une échelle de 0 à 1000. Il suit la méthode des banques, les 5C : Caractère, Capacité, Capital, Garanties et Conditions. Il monte avec une identité vérifiée, des livraisons à temps et des ventes régulières sur GWA.",
  "aide.q4": "Mon score est « bancable » : ça veut dire quoi ?",
  "aide.a4": "À partir de 500 sur 1000, avec ton identité vérifiée, ton profil peut être présenté à un partenaire financier (affacturage, crédit). Ce n’est pas une promesse de prêt : la banque décide.",
  "aide.q5": "Pourquoi mon score a changé ?",
  "aide.a5": "Ouvre la page Score : tu vois les 3 choses qui le font monter et les 3 qui le font baisser, avec un conseil pour chacune.",
  "aide.q6": "Comment rejoindre une coop ?",
  "aide.a6": "Demande le lien d’invitation à un admin coop, ou crée la tienne depuis Espace coopérative.",
  "offline.title": "Pas de connexion internet",
  "offline.body": "Ce qui s’affiche peut dater. Tout se met à jour quand le réseau revient.",
  "offline.queue": "{count} en attente d’envoi",
  "offline.feed": "Fil",
  "offline.shop": "Boutique",
  "offline.publish": "Publier",
  "offline.restored": "Connexion rétablie",
  "offline.syncing": "Synchronisation… {count} restante(s)",
} as const

export type MessageKey = keyof typeof fr

const en: Partial<Record<MessageKey, string>> = {
  "lang.label": "Language",
  "nav.home": "Home",
  "nav.shop": "Shop",
  "nav.publish": "Sell",
  "nav.explore": "Explore",
  "nav.messages": "Messages",
  "nav.profile": "Profile",
  "nav.login": "Sign in",
  "home.h1": "GWA feed: farm products and news from producers",
  "home.tab.all": "For you",
  "home.tab.following": "Following",
  "home.tab.products": "Products",
  "home.tab.posts": "Posts",
  "home.tab.postsLong": "Posts",
  "home.buy": "Buy",
  "home.buyAria": "Buy {name}",
  "home.categories": "Categories",
  "aide.kicker": "GWA Help",
  "aide.h1": "Need a hand?",
  "aide.intro": "Short answers. Or talk to Yelly / WhatsApp.",
  "aide.whatsappText": "Hello GWA, I need help.",
  "aide.backProfile": "Back to profile",
  "aide.contact": "Contact",
  "aide.q1": "What is protected payment?",
  "aide.a1": "You pay, and the money is held until you confirm delivery. Then the seller is paid.",
  "aide.q2": "How do I sell?",
  "aide.a2": "Sell → name, price, photos, town. Buyers find you in the Shop.",
  "aide.q3": "What is the trust score?",
  "aide.a3": "The SCG shows how reliable you are, on a scale of 0 to 1000. It follows the banks’ 5C method: Character, Capacity, Capital, Collateral and Conditions. It goes up with a verified identity, on-time deliveries and regular sales on GWA.",
  "aide.q4": "My score is “bankable”: what does it mean?",
  "aide.a4": "From 500 out of 1000, with a verified identity, your profile can be shown to a financial partner (invoice financing, credit). It is not a loan promise: the bank decides.",
  "aide.q5": "Why did my score change?",
  "aide.a5": "Open the Score page: you see the 3 things that raise it and the 3 that lower it, with a tip for each.",
  "aide.q6": "How do I join a co-op?",
  "aide.a6": "Ask a co-op admin for the invite link, or create your own from the Co-op space.",
  "offline.title": "No internet connection",
  "offline.body": "What you see may be out of date. Everything updates when the network is back.",
  "offline.queue": "{count} waiting to be sent",
  "offline.feed": "Feed",
  "offline.shop": "Shop",
  "offline.publish": "Sell",
  "offline.restored": "Back online",
  "offline.syncing": "Syncing… {count} left",
}

const DICTIONARIES: Record<Locale, Partial<Record<MessageKey, string>>> = { fr, en }

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (LOCALES as readonly string[]).includes(value)
}

/** Traduit une clé ; repli sur le français, puis sur la clé elle-même. */
export function translate(
  locale: Locale,
  key: MessageKey,
  vars?: Record<string, string | number>,
): string {
  const raw = DICTIONARIES[locale]?.[key] ?? fr[key] ?? key
  if (!vars) return raw
  return raw.replace(/\{(\w+)\}/g, (_, name: string) =>
    name in vars ? String(vars[name]) : `{${name}}`,
  )
}
