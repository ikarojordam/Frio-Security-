# Frio Security Mind — Standalone v4

Versão independente do Frio Security. **Não possui integração com Frio Manager** nesta entrega.

## Incluído
- Frio Eyes e normalização central de eventos
- Audit Resolver, Signal Matrix, Risk/Pulse, Chain, Forecast e Frio Brake
- Frio Mind com linguagem natural, gírias, confirmação e revalidação
- Conversation State curto e limitado em RAM
- configuração por frases para monitoramento, presets, snapshots, AutoResponse e Flows
- AutoResponse por padrões do servidor
- Staff Integrity / Behavior Profile sem inferir intenção pessoal
- Watchlist e Trust/Permission Fabric
- Anti-Raid, Anti-Nuke e análise de conteúdo
- Shadow, snapshots, diff e hooks de Recovery
- Protected Assets e Server Map
- Flow Engine com modo simulation/active
- Incident Center, auditoria e explicações
- moderação real: ban, kick, timeout, clear, lock/unlock e lockdown do dono
- painéis `/seguranca`, `/info`, `/incidente`, `/mod`, `/ajuda`
- health endpoint, filas limitadas, deduplicação, TTL caches e degradação de memória
- orçamento de hospedagem `240 MB`

## Arquivos
- `index.js` — MicroCore do bot
- `setup.sql` — schema Supabase
- `.env.example` — variáveis necessárias
- `package.json`
- `discloud.config`
- `README.md`

## Instalação
1. Rode `setup.sql` no Supabase.
2. Preencha as variáveis usando `.env.example`.
3. Ative no Discord Developer Portal os intents necessários ao uso configurado do bot.
4. `npm install`
5. `npm start`

## Linguagem natural
Exemplos:
- `Frio, monitora @membro`
- `Frio, segurança forte`
- `Frio, o servidor tá seguro?`
- `Frio, cria snapshot agora`
- `Frio, quando perguntarem como comprar responde use o painel de compras`
- `Frio, se houver alteração crítica então alerta`

Ações críticas passam por autorização, prévia/confirmação quando aplicável, revalidação, execução e auditoria.

## Memória
`MEMORY_BUDGET_MB=240` define o orçamento operacional. O processo entra em modo degradado antes do teto e reduz contexto não crítico; Eyes/Reflex e proteções essenciais continuam ativos. 240 MB é um teto de hospedagem/engenharia, não garantia de RSS constante.

## Observações
O bot só consegue observar e restaurar o que a API do Discord, intents, permissões, hierarquia e dados de snapshot permitem. Recovery não promete restauração perfeita de estados que o Discord não expõe.
