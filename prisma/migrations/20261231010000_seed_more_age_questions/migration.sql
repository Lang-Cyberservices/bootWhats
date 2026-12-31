-- Mais 50 perguntas para o /sua-idade. As já existentes ficam; texto repetido é pulado
-- (o painel pode ter cadastrado alguma igual).
CREATE TEMPORARY TABLE `new_age_questions` (
    `id` INTEGER NOT NULL AUTO_INCREMENT PRIMARY KEY,
    `text` VARCHAR(255) NOT NULL
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT INTO `new_age_questions` (`text`) VALUES
    ('Se o seu celular quebrasse hoje e você tivesse que ficar 3 dias sem ele, o que mais te atrapalharia e o que você faria para passar o tempo?'),
    ('Como você costuma organizar as suas fotos e documentos importantes?'),
    ('Você prefere mandar áudio ou texto? Por quê?'),
    ('Qual foi a maior mudança tecnológica que você presenciou na sua vida e que te fez pensar: "ok, agora o futuro chegou"?'),
    ('Como você descobre músicas novas hoje em dia?'),
    ('O que você acha de usar inteligência artificial no dia a dia? Você usa para quê?'),
    ('Qual é a sua opinião sobre as redes sociais atuais? Qual delas você mais usa e qual você não aguenta mais?'),
    ('Quando você vai pesquisar uma dúvida rápida (tipo uma receita ou um endereço), onde você busca primeiro?'),
    ('Como você lida com compras online: você pesquisa muito, confia em reviews ou ainda prefere ir à loja física ver o produto?'),
    ('Se você pudesse "desinventar" uma tecnologia ou aplicativo moderno, qual seria e por quê?'),
    ('Qual filme ou série você assistiria mil vezes sem enjoar? O que faz ele ser tão bom para você?'),
    ('Como era um sábado perfeito para você há uns 10 anos e como é hoje?'),
    ('O que você costuma fazer quando tem um domingo inteiro livre e sem nenhuma obrigação?'),
    ('Qual show ou evento cultural você foi (ou sonha em ir) que considera inesquecível?'),
    ('Quando você ouve uma música antiga que ama, o que ela te traz à mente?'),
    ('Como você costuma consumir notícias e saber o que está acontecendo no mundo?'),
    ('Se você pudesse viajar para qualquer lugar do mundo por uma semana, qual seria o seu roteiro ideal (agitado, descanso, cultural...)?'),
    ('Qual é o tipo de humor que mais te faz rir hoje em dia? E o que você achava engraçado antes e hoje não vê mais graça?'),
    ('Você tem algum hobby manual ou offline? Se sim, qual e por que ele te relaxa?'),
    ('O que você acha das festas e baladas de hoje em dia em comparação às que você frequentava?'),
    ('O que você considera um "bom emprego" ou uma "carreira de sucesso" hoje?'),
    ('Como você lida com a ideia de trabalhar remotamente (home office) versus presencialmente?'),
    ('Qual é a sua maior preocupação financeira no momento?'),
    ('Se você ganhasse um dinheiro extra inesperado hoje (tipo uns R$ 5.000), qual seria a primeira coisa que você faria com ele?'),
    ('O que te deixa mais estressado ou cansado no final de um dia de trabalho/estudo?'),
    ('Como você lida com prazos e cobranças?'),
    ('Você prefere estabilidade e segurança ou liberdade e arriscar em algo novo? Por quê?'),
    ('Qual é o conselho profissional que você mais ouviu e que hoje você percebe se era bom ou furada?'),
    ('Se você pudesse mudar uma coisa na sua rotina de trabalho/estudo atual, o que seria?'),
    ('Como você define "sucesso pessoal" atualmente?'),
    ('O que te faz perder a paciência rapidamente hoje em dia?'),
    ('Como você faz novos amigos atualmente? É mais fácil ou mais difícil do que antes?'),
    ('O que é um "luxo" para você hoje (não necessariamente algo caro, mas algo que te faz sentir muito bem)?'),
    ('Qual é a qualidade que você mais valoriza em um parceiro(a) ou amigo(a) próximo(a)?'),
    ('Como você lida com conflitos ou desentendimentos com pessoas queridas?'),
    ('O que você achava muito importante há alguns anos e hoje percebeu que não faz a menor diferença?'),
    ('Se você pudesse dar um único conselho para uma versão sua de 5 anos atrás, o que diria?'),
    ('Qual é a sua relação com a sua família hoje? Como ela mudou com o tempo?'),
    ('O que te dá esperança em relação ao futuro do mundo/do Brasil?'),
    ('Você sente que o tempo está passando mais rápido agora? Por que você acha que isso acontece?'),
    ('Qual é a sua relação com a sua saúde e energia física hoje em dia? (Ex: sono, alimentação, dores, disposição).'),
    ('Qual é o seu "ritual" inegociável da manhã ou da noite?'),
    ('Como você lida com a bagunça ou a organização da sua casa/quarto?'),
    ('Se você pudesse escolher qualquer horário para acordar e dormir naturalmente, qual seria?'),
    ('Qual é a sua comida de conforto (aquela que te abraça num dia ruim)?'),
    ('O que você acha de cozinhar em casa versus pedir delivery?'),
    ('Como você reage quando um plano de sair com amigos é cancelado em cima da hora?'),
    ('Qual é a sua maior "preguiça" da semana (aquela tarefa simples que você sempre empurra com a barriga)?'),
    ('O que te faz sentir "velho(a)" ou "desatualizado(a)" de vez em quando?'),
    ('Como você imagina que vai estar a sua rotina ideal daqui a exatamente 10 anos?');

INSERT INTO `age_questions` (`text`)
SELECT n.`text` FROM `new_age_questions` n
WHERE NOT EXISTS (SELECT 1 FROM `age_questions` q WHERE q.`text` = n.`text`)
ORDER BY n.`id`;

DROP TEMPORARY TABLE `new_age_questions`;
