# Frio Security v0.0.1 Beta — Logs

Esta beta expande a `/central` com o **Log Studio**, permitindo configurar logs individualmente por evento, com canal próprio, ON/OFF, herança do canal padrão e níveis compact/full/technical.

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


## v5 — Central + DEV Call + Mind expandida
- `/central` e aliases `+central`, `.central`, `!central`, `?central`.
- `/dev` e aliases DEV.
- `+call`, `.call`, `!call`, `?call`: painel DEV para entrar/sair da call sem gravar áudio.
- Language Cortex ampliado com mais frases, consultas e configurações.
- Orçamento de memória: 300 MB com PRESSURE/DEGRADED/CRITICAL.
- Frio Manager continua removido.

## Frases adicionais v5
Exemplos reconhecidos/planejados no Cortex atual:
- Frio, abre a central
- Frio, onde configuro logs?
- Frio, tá tudo seguro?
- Frio, monitora @membro / fica de olho / vigia / bota em observação
- Frio, para de monitorar @membro
- Frio, bane / kika / castiga @membro
- Frio, segurança forte / máxima / normal / equilibrada
- Frio, só observa / não pune / só avisa
- Frio, logs no #canal
- Frio, faz backup / snapshot / salva o estado
- Frio, o que aconteceu? / teve raid? / teve nuke?
- Frio, quem apagou / quem baniu / quem deu adm?
- Frio, qual foi sua última ação?
- Frio, quando perguntarem X responde Y
- Frio, se X então alerta/loga/abre incidente/snapshot

Consultas forenses nunca inventam autoria quando o Audit Log não fornece evidência suficiente.


## v0.0.1 Beta.2 — DEV Global Logs

- `.devlogs aqui` / `+devlogs aqui` / `!devlogs aqui` / `?devlogs aqui`: DEV oficial define o canal central que recebe eventos de todas as guilds da instância.
- `.devlogs status`: mostra o destino atual.
- `.devlogs off`: desativa o encaminhamento global.
- `.logs @usuario` (também +/!/?): gera relatório HTML baixável. Developers consultam o escopo global; owner/Administrator consultam somente a guild atual.
- O HTML organiza auditoria + casos de moderação em timeline, com servidor, evento, papel, risco, decisão e metadados disponíveis.
- Eventos sem executor conclusivo permanecem como não identificados.

Após atualizar esta versão, execute `setup.sql` no Supabase para criar `dev_global_settings`.


## Cache Janitor
Limpeza automática de TTLs e referências reconstruíveis a cada 15s, sweep pesado a cada 120s e poda adaptativa em PRESSURE/DEGRADED/CRITICAL. Eyes/Reflex são preservados. O diagnóstico DEV mostra ciclos e itens removidos.


## Personality Engine — Frio
- Personalidade contextual: frio, observador, comediante, sarcasmo moderado, gírias e emojis ocasionais.
- Palavrão leve é raro e só aparece em contexto casual.
- Pulse SUSPICIOUS/DANGER/CRITICAL e linguagem de incidente desligam humor automaticamente.
- Respostas casuais não substituem evidência, autorização, Audit Log ou decisões do Frio Mind.
- Segurança e clareza sempre têm prioridade sobre personalidade.


## Integração Frio Manager (beta)
Se os três bots utilizam o mesmo Supabase, mantenha FRIO_SHARED_URL e FRIO_SHARED_SERVICE_KEY vazias: a integração usa as credenciais originais. Para um banco comercial separado, configure ambas. Execute ecosystem.sql uma única vez no banco compartilhado, além das migrações originais deste produto no seu banco próprio. A licença ativa e não expirada é obrigatória para funcionalidades do servidor. A ativação verifica se o comprador é dono ou possui ManageGuild. O heartbeat informa disponibilidade ao Manager. A pausa é lógica e tem latência de cache de até 15s (ações em andamento podem terminar); não desliga a aplicação. Instalações anteriores devem ser migradas antes da implantação. Nenhum pagamento de teste libera Premium. Testes de integração ao vivo ainda são necessários.
Relatórios de membros ficam limitados à guild autorizada e são enviados em DM; central global recebe alertas operacionais sem identificadores de membros.


## Hotfix Beta.3 — credenciais compartilhadas
Se o Supabase é o mesmo nos três bots, use SUPABASE_URL e a chave de servidor existente (SUPABASE_SERVICE_ROLE_KEY ou SUPABASE_KEY conforme o projeto). As duas variáveis FRIO_SHARED_* são opcionais e devem estar ambas vazias ou ambas preenchidas. A chave deve ter acesso service_role; não use anon. O SQL e as regras de licença não foram alterados.

## Catálogo multi-planos — Manager Beta.7 / produtos Beta.4
- Execute `catalog-migration.sql` **uma única vez** no Supabase compartilhado, depois de `ecosystem.sql`. Migração aditiva: mantém pedidos, licenças, verificação e dados anteriores. Importa o preço/duração antigos para um plano por aplicação.
- Atualize e inicie Tickets e Security: registram automaticamente o ID da própria aplicação a partir do cliente autenticado. A integração não exige nova variável. Caso a identidade já registrada pertença a outro bot, a aplicação registra um aviso e não substitui o registro silenciosamente.
- No Manager: `/loja_config > Aplicações e planos > Frio Security/Frio Tickets`. Ao abrir, sincroniza o cadastro com a identidade registrada. Crie planos com preço em reais (0.90 ou 0,90) e duração de 1 a 3650 dias. Até 25 durações distintas por produto; nenhum preço novo é inventado. Ative os planos e a aplicação. A validade continua sendo calculada a partir da confirmação do pagamento.
- Personalize título, descrição, cor HEX e banner HTTPS, escolha o canal e publique a vitrine individual. Re-publicação no mesmo canal atualiza a mensagem rastreada; ao mudar de canal, tenta remover a publicação anterior do próprio bot. Alterações atualizam a vitrine quando a mensagem ainda está acessível; publique novamente se necessário. Remova manualmente vitrines antigas da Beta.6.
- A área de clientes independente e as regras de pagamento continuam. O checkout usa o preço/duração do plano selecionado, verifica novamente os valores antes de criar o pedido e preserva o histórico dos pedidos existentes. Plano excluído não revoga licenças já compradas. A ativação de cada licença continua sujeita à validação existente.
- Pagamentos de teste não liberam licenças reais. Homologação com Discord/Supabase e pagamento continua necessária.
