import { expect, test } from "@playwright/test"

test("l'onglet Email propose le mot de passe et un code par e-mail", async ({ page }) => {
  await page.goto("/auth/login")
  await expect(page.getByRole("tab", { name: "Téléphone" })).toBeVisible()
  const emailTab = page.getByRole("tab", { name: "Email" })
  await expect(emailTab).toBeVisible()
  await emailTab.click()
  await expect(page.getByLabel("Email")).toBeVisible()
  await expect(page.getByLabel("Mot de passe")).toBeVisible()
  await expect(page.getByRole("button", { name: "Recevoir un code par e-mail" })).toBeVisible()
})
