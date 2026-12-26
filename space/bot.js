/*
 * Lets the bot play the original 2048. Loaded just before the game's own js/application.js, which starts the game.
 *
 * The game's files are unchanged. This script keeps hold of the game it starts, sends the board to the bot (worker.js)
 * and hands the game its moves, the way the game's own keyboard code does.
 */
(function () {
  var DIGITS = "0123456789abcdefgh"; // 0 is empty, 1 a 2, g a 65536
  var SPEEDS = [2, 5, 10, 25, 60, 200]; // moves a second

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
  var worker, asked = null, answer = null; // the board that the bot is thinking about, and its last move
  var due = 0, last = 0, restartAt = 0;
  var moving = false; // a move of the bot, not of the visitor
  var moves = 0; // for the tests
  var loading = null, trouble = null;
  var waiting = 0; // which of the endgame tables the bot can't go on without
  var shares = null; // how much there is of each table that is being worked out

  /*
   * The endgame tables: for the last 512 before a 32768 (9), which takes 330 MB, and for the last 256 before a 16384
   * (8), half of that. A phone gets by with the first. If the page didn't survive that the last time, there are none.
   */
  function tablesToMake() {
    var memory = navigator.deviceMemory; // in GB, 8 at most. Not every browser says.
    if (memory < 4 || note() === "making") return [];
    return window.matchMedia("(pointer: fine)").matches && !(memory < 8) ? [9, 8] : [9];
  }
  /** a word that outlives a crash of the page, but not its tab */
  function note(word) {
    try {
      if (word !== undefined) sessionStorage.setItem("bot-tables", word);
      return sessionStorage.getItem("bot-tables");
    } catch (error) {
      return null;
    }
  }

  function think() {
    var board = boardNow();
    if (game.over || asked === board || (answer && answer.board === board)) return;
    if (asked && !waiting) return; // one at a time
    if (waiting) waiting = 0, say(); // for a board that has changed since
    if (shares === null && /[b-g]/.test(board)) workOutTables(); // from a 2048 on
    asked = board;
    worker.postMessage({ board: board });
  }

  function workOutTables() {
    var making = tablesToMake();
    shares = {};
    if (!making.length) return;
    note("making");
    window.addEventListener("pagehide", function () { note(""); });
    worker.postMessage({ awaited: making });
    making.forEach(function (T) {
      var maker = new Worker("bot/tables.js");
      shares[T] = 0;
      maker.onmessage = function (event) {
        if ("share" in event.data) shares[T] = event.data.share;
        else end(event.data);
        say();
      };
      maker.onerror = function () { end(null); say(); }; // no room for it: the bot plays without
      maker.postMessage(T);
      function end(table) {
        maker.terminate();
        delete shares[T];
        if (table) worker.postMessage(table, [table.places.buffer]);
        else worker.postMessage({ awaited: Object.keys(shares).map(Number) });
        if (!Object.keys(shares).length) note("");
      }
    });
  }
  function percent(share) {
    return Math.floor(100 * share) + "%";
  }

  /** A 2048 is only the start. The game's "You win!" isn't drawn if the bot made it. */
  function keepGoing() {
    if (!game.won || game.keepPlaying === true) return;
    game.inputManager.emit("keepPlaying");
    if (latest) latest[1].terminated = false;
  }

  /** Makes the moves that are due. Above 60 a second there are several for each picture. */
  function play() {
    if (!playing || game.over) return;
    if (due >= 1 && answer && answer.board === boardNow()) {
      due -= 1;
      keepGoing();
      moving = true;
      game.inputManager.emit("move", answer.move);
      moving = false;
      keepGoing();
      moves++;
    }
    think();
  }

  function hear(event) {
    var data = event.data;
    if ("move" in data) {
      asked = null;
      answer = data;
      if (loading !== null || trouble || waiting) {
        loading = trouble = null;
        waiting = 0;
        due = 0;
        say();
      }
      play();
      return;
    }
    if ("loading" in data) loading = data.loading, trouble = null;
    if ("trouble" in data) trouble = data.trouble;
    if ("waiting" in data) waiting = data.waiting;
    say();
  }

  // The page only has to draw the last move of each picture.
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
      }
    } else if (playing) {
      restartAt = 0;
      due = Math.min(due + (passed * speed) / 1000, speed / 4 + 1);
      play();
    }
    drawLatest();
    window.requestAnimationFrame(frame);
  }

  function say() {
    var text = "It’s your turn. The bot can carry on from any board.";
    if (trouble === "browser") text = "This browser is too old for the bot, but you can play yourself.";
    else if (playing && trouble) text = "The download failed. Trying again.";
    else if (playing && loading !== null) text = "Loading what the bot has learned: " + percent(loading);
    else if (playing && waiting) text = "The next big merge is the hard part. The bot is working out its endgame first: " + percent(shares[waiting] || 0);
    else if (playing) {
      text = "The bot is playing. Press an arrow key or swipe to take over.";
      var made = Object.keys(shares || {}).map(function (T) { return shares[T]; });
      if (made.length) text += " It’s also working out its endgames: " + percent(Math.min.apply(null, made));
    }
    line.textContent = text;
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
    worker = new Worker("bot/worker.js");
    worker.onmessage = hear;

    var move = game.inputManager.events.move[0];
    game.inputManager.events.move[0] = function (direction) {
      if (!moving && playing) setPlaying(false);
      move(direction);
    };

    button.addEventListener("click", function () { setPlaying(!playing); });
    slider.max = SPEEDS.length - 1;
    slider.addEventListener("input", function () { setSpeed(+slider.value); });
    setSpeed(+slider.value);
    say();
    last = performance.now();
    window.requestAnimationFrame(frame);
  }

  window.bot = { board: boardNow, moves: function () { return moves; } }; // for the tests
})();
