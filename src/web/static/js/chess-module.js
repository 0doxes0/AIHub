// src/web/static/js/chess-module.js
// Chess module — validates and applies chess moves from ```chess blocks in messages.
// Depends on: Chess (window.Chess, loaded as ES module from /static/chess/chess.js)
//
// Integration: app.js context menu calls ChessModule.handlePlayChess() and
// ChessModule.handleLoadBoard() when the respective menu items are clicked.
// The context menu visibility control (show/hide based on message content) remains in app.js.

window.ChessModule = (function () {
    'use strict';

    let chessGame = null;       // chess.js Chess instance, persists across the session
    let socket = null;
    let showToast = null;
    let getCurrentSession = null; // function() => cachedCurrentSession

    function init(sock, toastFn, getSessionFn) {
        socket = sock;
        showToast = toastFn;
        getCurrentSession = getSessionFn;
    }

    /** 获取棋盘 ASCII 文本 */
    function getBoardAscii() {
        if (!chessGame) return '';
        return chessGame.ascii();
    }

    /** 获取棋子位置清单——明确告诉AI每一个棋子在什么位置 */
    function getPiecePositions() {
        if (!chessGame) return '';
        const pieceNames = {
            k: '王', q: '后', r: '车', b: '象', n: '马', p: '兵'
        };
        const order = ['k', 'q', 'r', 'b', 'n', 'p'];
        const lines = [];
        for (const color of ['w', 'b']) {
            const colorLabel = color === 'w' ? '白方' : '黑方';
            for (const type of order) {
                const squares = chessGame.findPiece({ type, color });
                if (squares.length > 0) {
                    lines.push(`${colorLabel}${pieceNames[type]}：${squares.join(', ')}`);
                }
            }
        }
        return lines.join('\n');
    }

    /** 获取游戏状态文本 */
    function getGameStatus() {
        if (!chessGame) return '';
        if (chessGame.isGameOver()) {
            if (chessGame.isCheckmate()) return `Checkmate — ${chessGame.turn() === 'w' ? 'Black' : 'White'} wins`;
            if (chessGame.isDraw()) return 'Draw (50-move or insufficient material)';
            if (chessGame.isStalemate()) return 'Stalemate';
            if (chessGame.isThreefoldRepetition()) return 'Draw (threefold repetition)';
            return 'Game Over';
        }
        const turn = chessGame.turn() === 'w' ? 'White' : 'Black';
        if (chessGame.isCheck()) return `${turn} to move — Check!`;
        return `${turn} to move`;
    }

    /** 获取走法分析（合法走法、将军、将杀 + 对手威胁） */
    function getMoveAnalysis() {
        if (!chessGame || chessGame.isGameOver()) return '';
        const moves = chessGame.moves({ verbose: true });
        if (moves.length === 0) return '';

        const checks = [];
        const mates = [];
        const captures = [];

        for (const move of moves) {
            const g = new Chess(move.after);
            if (g.isCheckmate()) {
                mates.push(move.san);
            } else if (g.isCheck()) {
                checks.push(move.san);
            }
            if (move.isCapture()) {
                captures.push(move.san);
            }
        }

        const allSans = moves.map(m => m.san);
        let text = `**合法走法（${moves.length}种）：** ${allSans.join(', ')}`;
        if (captures.length > 0) text += `\n**吃子走法：** ${captures.join(', ')}`;
        if (checks.length > 0) text += `\n**将军走法：** ${checks.join(', ')}`;
        if (mates.length > 0) text += `\n**⚠ 将杀走法：** ${mates.join(', ')}`;

        // 对手威胁分析：交换回合，看对手能吃我什么
        const fen = chessGame.fen();
        const oppFen = fen.replace(/^(\S+\s+)(\S)/, (_, pre, turn) => pre + (turn === 'w' ? 'b' : 'w'));
        try {
            const oppGame = new Chess(oppFen);
            const oppMoves = oppGame.moves({ verbose: true });
            const oppCaptures = oppMoves.filter(m => m.isCapture()).map(m => m.san);
            const oppChecks = [];
            const oppMates = [];
            for (const m of oppMoves) {
                const g2 = new Chess(m.after);
                if (g2.isCheckmate()) oppMates.push(m.san);
                else if (g2.isCheck()) oppChecks.push(m.san);
            }
            if (oppCaptures.length > 0 || oppChecks.length > 0 || oppMates.length > 0) {
                text += `\n`;
                if (oppCaptures.length > 0) text += `\n对方吃子威胁：${oppCaptures.join(', ')}`;
                if (oppChecks.length > 0) text += `\n对方将军威胁：${oppChecks.join(', ')}`;
                if (oppMates.length > 0) text += `\n**对方将杀威胁：${oppMates.join(', ')}**`;
            }
        } catch (e) {
            // FEN交换回合可能失败（如残局特殊状态），跳过
        }

        return text;
    }

    /** 发送棋盘状态消息 */
    function sendBoardMessage() {
        const ascii = getBoardAscii();
        const status = getGameStatus();
        const fen = chessGame.fen();
        const positions = getPiecePositions();
        const analysis = getMoveAnalysis();
        let message = `\`\`\`\n${ascii}\`\`\`\n**${status}**\n\nFEN: \`${fen}\`\n\n**棋子位置：**\n${positions}`;
        if (analysis) message += `\n\n${analysis}`;

        // 覆盖已有的棋盘消息，避免聊天历史重复
        const boardMarker = '**棋子位置：**';
        const session = getCurrentSession();
        if (session?.chat_history) {
            for (let i = 0; i < session.chat_history.length; i++) {
                const msg = session.chat_history[i];
                if (msg && msg.content && msg.content.includes(boardMarker)) {
                    socket.emit('delete_message', { index: i });
                    break;
                }
            }
        }

        socket.emit('user_text_input', {
            text: message,
            sender_name: 'System'
        });
    }

    /** 处理 Play Chess 右键操作 */
    function handlePlayChess(messageContent) {
        const match = messageContent.match(/```chess\s*\n([\s\S]*?)\n```/);
        if (!match) {
            showToast('No chess move found in this message. Expected format: ```chess\\n<move>\\n```', true);
            return;
        }
        const sanMove = match[1].trim();

        if (!chessGame) {
            chessGame = new Chess();
        }

        let move;
        try {
            move = chessGame.move(sanMove);
        } catch (e) {
            socket.emit('user_text_input', {
                text: `走法非法：**${sanMove}**。${e.message}。请重新走一步合法的。`,
                sender_name: 'System'
            });
            return;
        }

        if (!move) {
            socket.emit('user_text_input', {
                text: `走法非法：**${sanMove}**。请重新走一步合法的。`,
                sender_name: 'System'
            });
            return;
        }

        const color = move.color === 'w' ? 'White' : 'Black';
        const capture = move.captured ? ` x${move.captured}` : '';
        const moveDesc = `${color} plays **${move.san}** (${move.from}→${move.to}${capture})`;
        socket.emit('user_text_input', {
            text: moveDesc,
            sender_name: 'System'
        });
        sendBoardMessage();
    }

    /** 从消息内容中提取FEN并恢复棋盘状态 */
    function handleLoadBoard(messageContent) {
        const fenMatch = messageContent.match(/FEN:\s*`([^`]+)`/);
        if (!fenMatch) {
            showToast('No FEN found in this message.', true);
            return;
        }
        const fen = fenMatch[1].trim();
        if (!chessGame) {
            chessGame = new Chess();
        }
        try {
            chessGame.load(fen);
        } catch (e) {
            showToast('Failed to load FEN: ' + e.message, true);
            return;
        }
        sendBoardMessage();
    }

    return {
        init,
        handlePlayChess,
        handleLoadBoard
    };
})();
