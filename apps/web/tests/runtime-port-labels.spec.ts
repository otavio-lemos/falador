// Runtime + porta reais nas etapas e nos cabeçalhos dos logs (contrato novo:
// capture → asr.transcript → translate.llm → out.speech).
import { test, expect, type Page } from '@playwright/test';

async function openRunner(page: Page, flow: string) {
  await page.goto('/');
  await page.getByRole('combobox', { name: 'Workflow', exact: true }).click();
  await page.getByRole('option', { name: flow, exact: true }).click();
  await page.getByRole('button', { name: 'Runner' }).click();
}
const stage = (page: Page, label: string) =>
  page.locator('.stage-dd').filter({ hasText: label }).locator('.stage-dd-solution');

test('Transcription (stream) e Translate mostram as portas dos respectivos serviços', async ({ page }) => {
  await page.route('**/api/models**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      omlx: ['Hy-MT2-1.8B-8bit'],
      cache: ['mlx-community/nemotron-3.5-asr-streaming-0.6b'],
      details: [{ id: 'Hy-MT2-1.8B-8bit', model_type: 'llm' }],
    }),
  }));
  await openRunner(page, 'transcript-translate');
  await expect(stage(page, 'Transcription')).toHaveText('MLX-AUDIO:8090');
  await expect(stage(page, 'Translate')).toHaveText('OMLX:8080');
  await expect(stage(page, 'Input')).toHaveText('NODE.JS:8787');
});

test('Speech (out.speech) mostra MLX-AUDIO:8091 e troca de modelo troca a porta', async ({ page }) => {
  await page.route('**/api/models**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      omlx: ['LFM3-Omni-2B-MLX-8bit'],
      cache: ['LiquidAI/LFM3-Audio-2B-MLX-8bit', 'mlx-community/Kokoro-82M-bf16'],
      details: [],
    }),
  }));
  await openRunner(page, 'transcript-translate-speech');
  await expect(stage(page, 'Speech')).toHaveText('MLX-AUDIO:8091');

  const st = page.locator('.stage-dd').filter({ hasText: 'Speech' });
  const modelCombo = st.getByRole('combobox').nth(1);
  await modelCombo.click();
  await expect(page.getByRole('option').filter({ hasText: 'LFM3-Omni-2B-MLX-8bit' })).toHaveCount(1);
  await page.getByRole('option').filter({ hasText: 'LFM3-Omni-2B-MLX-8bit' }).first().click();
  await expect(stage(page, 'Speech')).toHaveText('MLX-VLM:8092');

  await modelCombo.click();
  await expect(page.getByRole('option').filter({ hasText: 'LFM3-Omni-2B-MLX-8bit' })).toHaveCount(1);
  await page.getByRole('option').filter({ hasText: /LFM3-Audio/ }).first().click();
  await expect(stage(page, 'Speech')).toHaveText('MLX-AUDIO:8091');
});

test('cabeçalhos dos logs são só RUNTIME:PORTA', async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem('falador.logServices', JSON.stringify(['web', 'asr', 'omlx', 'tts'])));
  await openRunner(page, 'transcript-translate-speech');
  const titles = page.locator('.logs-block-title');
  await expect(titles).toContainText(['NODE.JS:8787', 'MLX-AUDIO:8090', 'OMLX:8080', 'MLX-AUDIO:8091']);
});
