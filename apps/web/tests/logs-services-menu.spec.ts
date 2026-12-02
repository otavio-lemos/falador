// Regressão (2026-11-24): menu aberto do dropdown "Selecionar componentes" do
// Logs/Auditoria ficava cortado pela borda do painel (`.logs-panel`/`.logs-panel-head`
// tinham overflow != visible — bug idêntico ao runner bar, 2026-11-23).
// O Carbon pode abrir o menu para cima ou para baixo conforme o espaço; o que
// interessa é o ÚLTIMO item estar hittável (clicável de verdade), não coberto.
import { test, expect } from '@playwright/test';

test.use({ viewport: { width: 1920, height: 1000 } });

test('logs services dropdown menu renders outside the panel bounds', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Runner' }).click();

  const panel = page.locator('.logs-panel');
  await expect(panel).toBeVisible();

  await page.locator('.logs-panel-services button').first().click();
  const menu = page.locator('.logs-panel-services .cds--list-box__menu');
  await expect(menu).toBeVisible();

  const lastItem = menu.locator('.cds--list-box__menu-item').last();
  await expect(lastItem).toBeVisible();

  // clique real = prova de que o item não está coberto nem cortado
  await lastItem.click();
  // após clicar, o MultiSelect deixa de estar vazio (item selecionado)
  await expect(page.locator('.logs-panel-services')).toContainText(/1\b/);
});
