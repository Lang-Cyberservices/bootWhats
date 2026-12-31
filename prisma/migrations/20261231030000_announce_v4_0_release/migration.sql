-- `version` é única e já existe um "4.0", anunciado em agosto/2026. A linha antiga só muda de
-- rótulo (o histórico fica) para a versão 4.0 definitiva poder usar o número.
UPDATE version_announcements SET version = '4.0-2026-08' WHERE version = '4.0';

-- sent nasce false: o VersionAnnouncer envia para todos os grupos no próximo restart do bot.
-- O texto fala em "hoje à meia-noite": precisa ir ao ar em 31/12/2026.
INSERT INTO version_announcements (version, notes, createdAt)
VALUES (
    '4.0',
    '🚀 Diógenes chegou à versão 4.0! 🏺✨

🔧 Foram diversas alterações, principalmente onde vocês não veem, para melhorar a performance e deixar tudo mais rápido e estável.

🎂 /minhaidade
Tomamos atitudes para saber a idade real de todos. Digite o comando, responda às perguntas com sinceridade e eu conto para o grupo. 👀

🏆 Os ranks serão zerados hoje à meia-noite!
Finalmente certas pessoas sairão dele. 😏 Todo mundo começa o ano do zero.

📖 Lista completa de comandos:
🌐 https://diogenes.ia.br',
    NOW()
);
