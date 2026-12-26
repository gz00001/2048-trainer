/*
 * Lets the bot play the original 2048. Loaded just before the game's own js/application.js, which starts the game.
 *
 * The game's files are unchanged. This script keeps hold of the game it starts, and hands it moves the way its own
 * keyboard code does. It also gives the page random numbers from a sequence that the server knows, so that the server
 * can answer many moves at once: the new tiles are as random as ever, only predictable for someone who knows the number
 * the sequence started with. The bot doesn't look at them. It decides every move from the board alone.
 */
(function () {
  var DIGITS = "0123456789abcdefgh"; // 0 is empty, 1 a 2, g a 65536
  var SPEEDS = [2, 5, 10, 25, 60, 200]; // moves a second
  var seed = crypto.getRandomValues(new Uint32Array(1))[0];

  // mulberry32, as in native/engine.h
  Math.random = function () {
    seed = (seed + 0x6d2b79f5) >>> 0;
    var t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  var game;
  var Original = GameManager;
  GameManager = function (size, input, actuator, storage) {
    game = this;
    Original.call(this, size, input, actuator, storage);
    begin();
  };
  GameManager.prototype = Original.prototype;

  function boardNow() {
    var text = "";
    for (var y = 0; y < 4; y++)
      for (var x = 0; x < 4; x++) {
        var tile = game.grid.cells[x][y];
        text += tile ? DIGITS[Math.log2(tile.value)] : "0";
      }
    return text;
  }

  var button, slider, speedText, line;
  var playing = true, speed = 10;
  var batches = []; // answers of the server that are still to be played: { from, moves, board, seed }
  var played = 0; // moves of the first one that have been made
  var asking = false, wait = 0; // no new question before this time
  var due = 0, last = 0, restartAt = 0;
  var moving = false; // a move of the bot, not of the visitor
  var moves = 0, apart = 0; // for the tests

  function ask() {
    var tail = batches[batches.length - 1];
    var from = tail ? tail.board : boardNow();
    var fromSeed = tail ? tail.seed : seed;
    var count = Math.min(500, Math.max(10, Math.ceil(speed * 1.5)));
    asking = true;
    fetch("moves", { method: "POST", body: JSON.stringify({ board: from, seed: fromSeed, count: count }) })
      .then(function (answer) {
        if (!answer.ok) throw answer.status;
        return answer.json();
      })
      .then(function (answer) {
        asking = false;
        var now = batches[batches.length - 1];
        // the visitor may have moved, or started a new game, while the bot was thinking
        if (now !== tail || (!tail && (from !== boardNow() || fromSeed !== seed))) return;
        if (answer.moves) batches.push({ moves: answer.moves, board: answer.board, seed: answer.seed });
        say();
      })
      .catch(function () {
        asking = false;
        wait = performance.now() + 2000;
        say("Waiting for the bot to wake up.");
      });
  }

  function left() {
    var n = -played;
    batches.forEach(function (batch) { n += batch.moves.length; });
    return n;
  }

  function forget() {
    batches = [];
    played = 0;
  }

  function step() {
    if (game.won && game.keepPlaying !== true) game.inputManager.emit("keepPlaying"); // 2048 is only the start
    var batch = batches[0];
    moving = true;
    game.inputManager.emit("move", +batch.moves[played++]);
    moving = false;
    moves++;
    if (played === batch.moves.length) {
      if (batch.board === boardNow() && batch.seed === seed) {
        batches.shift();
        played = 0;
      } else {
        apart++; // the page and the server don't agree: ask again from this board
        forget();
      }
    }
  }

  // Above 60 moves a second several fall in one picture: the page only has to draw the last.
  var draw, latest;
  function drawOncePerFrame() {
    draw = game.actuator.actuate;
    game.actuator.actuate = function (grid, state) {
      latest = [grid, state];
    };
  }
  function drawLatest() {
    if (!latest) return;
    draw.call(game.actuator, latest[0], latest[1]);
    latest = null;
  }

  function frame(now) {
    var passed = Math.min(now - last, 250);
    last = now;
    if (playing && game.over) {
      if (!restartAt) restartAt = now + 4000;
      if (now >= restartAt) {
        restartAt = 0;
        game.inputManager.emit("restart");
        drawLatest();
      }
    } else if (playing) {
      restartAt = 0;
      due = Math.min(due + (passed * speed) / 1000, speed / 4 + 1);
      while (due >= 1 && left() > 0 && !game.over) {
        due -= 1;
        step();
      }
      if (!asking && now >= wait && !game.over && left() < speed) ask();
    }
    drawLatest();
    window.requestAnimationFrame(frame);
  }

  function say(text) {
    line.textContent = text || (playing ? "The bot is playing. Press an arrow key or swipe to take over." : "It’s your turn. The bot can carry on from any board.");
    button.textContent = playing ? "Pause the bot" : "Let the bot play";
  }

  function setPlaying(on) {
    playing = on;
    due = 0;
    restartAt = 0;
    say();
  }

  function setSpeed(step) {
    speed = SPEEDS[step];
    speedText.textContent = speed + " moves a second";
    // sliding takes a tenth of a second: from there on, tiles just appear where they go
    document.body.classList.toggle("bot-fast", speed > 10);
  }

  function begin() {
    button = document.getElementById("bot-button");
    slider = document.getElementById("bot-speed");
    speedText = document.getElementById("bot-speed-text");
    line = document.getElementById("bot-line");
    drawOncePerFrame();

    var move = game.inputManager.events.move[0];
    game.inputManager.events.move[0] = function (direction) {
      if (!moving) {
        if (playing) setPlaying(false);
        forget();
      }
      move(direction);
    };
    game.inputManager.on("restart", forget);

    button.addEventListener("click", function () { setPlaying(!playing); });
    slider.max = SPEEDS.length - 1;
    slider.addEventListener("input", function () { setSpeed(+slider.value); });
    setSpeed(+slider.value);
    say();
    last = performance.now();
    window.requestAnimationFrame(frame);
  }

  window.bot = { board: boardNow, count: function () { return { moves: moves, apart: apart }; } }; // for the tests
})();
