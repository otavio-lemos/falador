// Popup page for PROMPT FALADOR - browser popup (window.open)
import { useState } from 'react';
import { Button, Checkbox, TextInput } from '@carbon/react';
import { ArrowDown, ArrowUp, Checkmark } from '@carbon/icons-react';

const PROMPTS = [
  { id: '1', label: 'ANALISE DE RUNTIME E INVENTÁRIO', template: '1- ANALISE DE RUNTIME E INVENTÁRIO' },
  { id: '2', label: 'ANALISE PROFUNDA DE NETWORK E SEGURANÇA', template: '2- ANALISE PROFUNDA DE NETWORK E SEGURANÇA COM O FALADOR NO IP [   .   .   .   ]' },
  { id: '3', label: 'ANALISE DE LOGS DO SISTEMA', template: '3- ANALISE DE LOGS DO SISTEMA' },
  { id: '4', label: 'ANALISE DO BANCO DE DADOS', template: '4- ANALISE DO BANCO DE DADOS [ESCREVA NOME DA SOLUÇÃO] PELO MOTIVO DE [MOTIVO]. USE OS ACESSOS USERDB: USERDBPW: USERHOME: OUTRAS INFOS CASO NECESSÁRIO.' },
  { id: '5', label: 'ANALISE DE USUÁRIOS, GRUPOS, AUTENTICAÇÃO', template: '5- ANALISE DE USUÁRIOS, GRUPOS, AUTENTICAÇÃO' },
  { id: '6', label: 'ANALISE DA SOLUÇÃO', template: '6- ANALISE DA SOLUÇÃO [DESCREVA A SOLUÇÃO E DE DICAS AUXILIANDO O FALADOR]' },
  { id: '7', label: 'INSTALE A SOLUÇÃO', template: '7- INSTALE A SOLUÇÃO [DESCREVA FONTE, CONFIG DESEJADA, DE DICAS, MANUAIS FONTES DE CONHECIMENTO]' },
  { id: '8', label: 'CONFIGURAR CLIENTES', template: '8- CONFIGURAR CLIENTES [SATELLITE, ANSIBLE, KERBEROS, VM, WORKER] COM BASE NO [SOURCES DE CONHECIMENTO]' },
  { id: '9', label: 'CONFIGURAR SERVIDOR', template: '9- CONFIGURAR SERVIDOR [DESCREVA SOLUCAO] COM BASE NO [SOURCES DE CONHECIMENTO]' },
  { id: '10', label: 'ESTOU COM SORTE', template: '10- ESTOU COM SORTE.' },
];

const SSH_FIELDS = [
  { id: 'ips', label: 'IP OU IPS', type: 'text', placeholder: 'ex: 192.168.1.10,192.168.1.11' },
  { id: 'user', label: 'USER', type: 'text', placeholder: 'ex: admin' },
  { id: 'userpw', label: 'USERPW', type: 'password', placeholder: 'senha do usuário' },
  { id: 'bastion', label: 'BASTION', type: 'text', placeholder: 'ex: bastion.empresa.com' },
  { id: 'bastionpw', label: 'BASTIONPW', type: 'password', placeholder: 'senha do bastion' },
  { id: 'sshport', label: 'SSHPORT', type: 'text', placeholder: 'ex: 22' },
  { id: 'sshtunnel', label: 'SSHTUNNEL', type: 'text', placeholder: 'ex: true/false' },
  { id: 'sshproxy', label: 'SSHPROXY', type: 'text', placeholder: 'ex: proxy.empresa.com:8080' },
];

export function PromptFaladorPopupPage() {
  const [sshConfig, setSshConfig] = useState<Record<string, string>>({
    ips: '', user: '', userpw: '', bastion: '', bastionpw: '', sshport: '22', sshtunnel: 'true', sshproxy: '',
  });
  const [selectedPrompts, setSelectedPrompts] = useState<string[]>([]);

  const handleExecute = () => {
    const prompts = selectedPrompts
      .map((id) => PROMPTS.find((p) => p.id === id))
      .filter((p): p is (typeof PROMPTS)[number] => Boolean(p))
      .map((p) => {
        let t = p.template;
        for (const [k, v] of Object.entries(sshConfig)) {
          t = t.replace(new RegExp(`\\[${k.toUpperCase()}\\]`, 'g'), v);
          t = t.replace(new RegExp(`\\[${k}\\]`, 'g'), v);
        }
        return t;
      }).filter(Boolean);

    // Send to parent window
    window.opener?.postMessage({ type: 'PROMPT_FALADOR_EXECUTE', prompts, sshConfig }, '*');
    window.close();
  };

  const handleCancel = () => {
    window.close();
  };

  const move = (id: string, dir: -1 | 1) => {
    setSelectedPrompts((prev) => {
      const idx = prev.indexOf(id);
      const to = idx + dir;
      if (idx < 0 || to < 0 || to >= prev.length) return prev;
      const next = [...prev];
      [next[idx], next[to]] = [next[to], next[idx]];
      return next;
    });
  };

  return (
    <div style={{ padding: '16px', minWidth: '900px', fontFamily: 'IBM Plex Sans, sans-serif' }}>
      <div style={{ marginBottom: '16px', borderBottom: '1px solid var(--cds-border-01, #393939)', paddingBottom: '16px' }}>
        <h1 style={{ fontSize: '1.25rem', fontWeight: 600, margin: 0 }}>PROMPT FALADOR — especialista-ti</h1>
      </div>

      <hr style={{ border: 'none', borderTop: '1px solid var(--cds-border-01, #393939)', margin: '0 0 16px' }} />

      {/* SSH Config Row - FIRST LINE */}
      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '24px', alignItems: 'flex-end' }}>
        {SSH_FIELDS.map((field) => (
          <div key={field.id} style={{ flex: '1 1 180px', minWidth: '160px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <TextInput
              id={`prompt-falador-ssh-${field.id}`}
              labelText={field.label}
              type={field.type}
              size="sm"
              placeholder={field.placeholder}
              value={sshConfig[field.id]}
              onChange={(e) => setSshConfig((prev) => ({ ...prev, [field.id]: e.target.value }))}
              style={{ fontSize: '0.875rem', width: '100%' }}
            />
          </div>
        ))}
      </div>

      <hr style={{ border: 'none', borderTop: '1px solid var(--cds-border-01, #393939)', margin: '0 0 24px' }} />

      {/* 10 PROMPTS as checkboxes */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '24px' }}>
        {PROMPTS.map((prompt) => (
          <Checkbox
            key={prompt.id}
            id={`prompt-falador-${prompt.id}`}
            labelText={prompt.label}
            checked={selectedPrompts.includes(prompt.id)}
            onChange={(e) => {
              if (e.target.checked) {
                setSelectedPrompts((prev) => [...prev, prompt.id]);
              } else {
                setSelectedPrompts((prev) => prev.filter((id) => id !== prompt.id));
              }
            }}
            style={{ width: '100%' }}
          />
        ))}
      </div>

      {/* Ordem de execução (reordenável) */}
      {selectedPrompts.length > 0 && (
        <div style={{ marginBottom: '24px' }}>
          <h2 style={{ fontSize: '0.95rem', fontWeight: 600, margin: '0 0 8px' }}>Ordem de execução (o que executa primeiro)</h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            {selectedPrompts.map((id, idx) => {
              const p = PROMPTS.find((x) => x.id === id);
              return (
                <div key={id} style={{ display: 'flex', alignItems: 'center', gap: '8px', border: '1px solid var(--cds-border-01, #393939)', padding: '4px 8px' }}>
                  <span style={{ fontWeight: 600, minWidth: '20px' }}>{idx + 1}</span>
                  <span style={{ flex: 1 }}>{p?.label ?? id}</span>
                  <Button kind="ghost" size="sm" hasIconOnly renderIcon={ArrowUp} iconDescription="Subir" disabled={idx === 0} onClick={() => move(id, -1)} />
                  <Button kind="ghost" size="sm" hasIconOnly renderIcon={ArrowDown} iconDescription="Descer" disabled={idx === selectedPrompts.length - 1} onClick={() => move(id, 1)} />
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Action buttons */}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '12px' }}>
        <Button kind="secondary" size="md" onClick={handleCancel}>
          Cancelar
        </Button>
        <Button kind="primary" size="md" renderIcon={Checkmark} onClick={handleExecute} disabled={selectedPrompts.length === 0}>
          Executar
        </Button>
      </div>
    </div>
  );
}
