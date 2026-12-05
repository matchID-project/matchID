#!/usr/bin/env node
// Puits SMTP minimal, pour la pile de bench uniquement (revue point 2).
//
// deces-backend envoie un courriel à chaque soumission de job
// (`sendJobUpdate`, `src/processStream.ts:513-560`) ; l'échec est avalé
// (`src/mail.ts:233`), mais chaque envoi tenterait une résolution DNS vers un
// hôte absent et retarderait la réponse de `POST /search/csv` d'une manière qui
// dépend du réseau du poste, donc non reproductible. Ce puits accepte tout et
// jette le message : aucune donnée n'en sort, aucun port n'est publié.
//
// Lancé dans l'image backend (aucune image de plus) :
//   entrypoint: ["node", "/proxy/smtp-sink.mjs"]
// Variables : SMTP_SINK_PORT (1025).

import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.SMTP_SINK_PORT || 1025);
const MAX_MESSAGES = Number(process.env.SMTP_SINK_MAX || 2000);

export function createSinkServer({ port = PORT, log = () => {} } = {}) {
  let messages = 0;
  const server = createServer((socket) => {
    let buffer = '';
    let inData = false;
    let message = { from: null, recipients: 0 };

    const write = (line) => socket.write(`${line}\r\n`);
    write('220 engine-bench smtp sink');

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\r\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        index = buffer.indexOf('\r\n');

        if (inData) {
          if (line === '.') {
            inData = false;
            messages += 1;
            log({ event: 'message', messages, from: message.from, recipients: message.recipients });
            message = { from: null, recipients: 0 };
            if (messages > MAX_MESSAGES) {
              write('451 too many messages for the bench sink');
              socket.end();
              return;
            }
            write('250 2.0.0 OK queued (sink)');
          }
          continue;
        }

        const command = line.slice(0, 4).toUpperCase();
        if (command === 'EHLO' || command === 'HELO') {
          socket.write('250-engine-bench\r\n');
          write('250 8BITMIME');
        } else if (command === 'MAIL') {
          const match = /FROM:\s*<([^>]*)>/i.exec(line);
          message.from = match ? match[1] : null;
          write('250 2.1.0 OK');
        } else if (command === 'RCPT') {
          message.recipients += 1;
          write('250 2.1.5 OK');
        } else if (command === 'DATA') {
          inData = true;
          write('354 End data with <CR><LF>.<CR><LF>');
        } else if (command === 'RSET' || command === 'NOOP') {
          write('250 2.0.0 OK');
        } else if (command === 'QUIT') {
          write('221 2.0.0 Bye');
          socket.end();
          return;
        } else {
          write('250 2.0.0 OK (sink)');
        }
      }
    });
    socket.on('error', () => {
      /* client interrompu : rien à faire */
    });
  });
  server.on('error', (error) => log({ event: 'error', message: error.message }));
  return {
    server,
    messages: () => messages,
    listen: (callback) => server.listen(port, '0.0.0.0', callback),
  };
}

function main() {
  const sink = createSinkServer({
    log: (event) => process.stdout.write(`${JSON.stringify({ sink: 'smtp', ...event })}\n`),
  });
  sink.listen(() => process.stdout.write(`${JSON.stringify({ sink: 'listening', port: PORT })}\n`));
  const shutdown = () => sink.server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
