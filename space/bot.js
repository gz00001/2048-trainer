/*
 * Lets the bot play the original 2048. Loaded just before the game's own js/application.js, which starts the game.
 *
 * The game's files are unchanged. This script keeps hold of the game it starts, sends the board to the bot (worker.js)
 * and hands the game its moves, the way the game's own keyboard code does.
 */
(function () {
  var DIGITS = "0123456789abcdefgh"; // 0 is empty, 1 a 2, g a 65536
  var SPEEDS = [2, 5, 10, 25, 60, 200, 500, 1000]; // moves a second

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

  var button, slider, fullSpeed, animations, speedText, line;
  var playing = true, speed = 10;
  var worker, asked = null, answer = null; // the board that the bot is thinking about, and its last move
  var due = 0, last = 0, restartAt = 0;
  var countedAt = 0, counted = 0, really = 0; // how many moves a second it really makes
  var moving = false; // a move of the bot, not of the visitor
  var moves = 0; // for the tests
  var loading = null, trouble = null;
  var share = null; // how much there is of the endgame table, while it is being worked out
  var maker; // of that table

  /*
   * The endgame table, for the last 512 before a 32768, takes 330 MB. It helps a little, so only computers with enough
   * memory make it, and not if the page didn't survive that the last time.
   */
  function hasRoom() {
    var memory = navigator.deviceMemory; // in GB, 8 at most. Not every browser says.
    return window.matchMedia("(pointer: fine)").matches && !(memory < 8) && note() !== "making";
  }
  /** a word that outlives a crash of the page, but not its tab */
  function note(word) {
    try {
      if (word !== undefined) sessionStorage.setItem("bot-table", word);
      return sessionStorage.getItem("bot-table");
    } catch (error) {
      return null;
    }
  }

  function think() {
    var board = boardNow();
    if (game.over || asked === board || (answer && answer.board === board)) return;
    if (asked) return; // one at a time
    if (maker === undefined && /[b-g]/.test(board)) workOutTable(); // from a 2048 on
    asked = board;
    worker.postMessage({ board: board });
  }

  function workOutTable() {
    maker = null;
    if (!hasRoom()) return;
    note("making");
    window.addEventListener("pagehide", function () { note(""); });
    maker = new Worker("bot/tables.js");
    share = 0;
    maker.onmessage = function (event) {
      if ("share" in event.data) share = event.data.share;
      else {
        worker.postMessage(event.data, [event.data.places.buffer]);
        end();
      }
      say();
    };
    maker.onerror = function () { end(); say(); }; // no room for it: the bot plays without
    maker.postMessage(9);
    function end() {
      maker.terminate();
      share = null;
      note("");
    }
  }
  function percent(part) {
    return Math.floor(100 * part) + "%";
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
    if ((due >= 1 || fullSpeed.checked) && answer && answer.board === boardNow()) {
      due = Math.max(due - 1, 0);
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
      if (loading !== null || trouble) {
        loading = trouble = null;
        due = 0;
        say();
      }
      play();
      return;
    }
    if ("loading" in data) loading = data.loading, trouble = null;
    if ("trouble" in data) trouble = data.trouble;
    say();
  }

  // The page only has to draw the last move of each picture.
  var draw, latest, rings;
  function drawOncePerFrame() {
    draw = game.actuator.actuate;
    game.actuator.actuate = function (grid, state) {
      latest = [grid, state];
      if (playing && animations.checked) findMerges(grid);
    };
  }

  /**
   * Too fast for tiles to slide, a merge can still be seen by the ring around it. Not every one: half as large a tile is
   * made twice as often, so only those large enough to come about three times a second or less.
   */
  function findMerges(grid) {
    var rate = fullSpeed.checked ? really : speed, large = Math.max(128, 0.66 * rate), most = 0, how = 0;
    grid.eachCell(function (x, y, tile) {
      if (!tile) return;
      if (tile.value === most) how++;
      if (tile.value > most) most = tile.value, how = 1;
    });
    grid.eachCell(function (x, y, tile) {
      if (tile && tile.mergedFrom && tile.value >= large) ring(x, y, tile.value === most && how === 1 && most >= 512);
    });
  }
  function ring(x, y, largest) {
    if (!rings) {
      rings = document.createElement("div");
      rings.className = "tile-container bot-rings";
      document.querySelector(".game-container").appendChild(rings);
    }
    if (rings.childNodes.length > 20) return; // a page in the background doesn't animate, so they would pile up
    var one = document.createElement("div"), inner = document.createElement("div");
    one.className = "tile bot-ring tile-position-" + (x + 1) + "-" + (y + 1) + (largest ? " bot-largest" : "");
    inner.className = "tile-inner";
    inner.addEventListener("animationend", function () { rings.removeChild(one); });
    one.appendChild(inner);
    rings.appendChild(one);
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
    countMoves(now);
    window.requestAnimationFrame(frame);
  }

  function say() {
    var text = "It’s your turn. The bot can carry on from any board.";
    if (trouble === "browser") text = "This browser is too old for the bot, but you can play yourself.";
    else if (playing && trouble) text = "The download failed. Trying again.";
    else if (playing && loading !== null) text = "Loading what the bot has learned: " + percent(loading);
    else if (playing) {
      text = "The bot is playing. Press an arrow key or swipe to take over.";
      if (share !== null) text += " It’s also working out its endgame: " + percent(share);
    }
    line.textContent = text;
    button.textContent = playing ? "Pause the bot" : "Let the bot play";
  }

  function setPlaying(on) {
    playing = on;
    due = 0;
    restartAt = 0;
    setMotion();
    say();
  }

  function setSpeed() {
    speed = SPEEDS[+slider.value];
    slider.disabled = fullSpeed.checked;
    if (!fullSpeed.checked) speedText.textContent = speed + " moves a second";
    countedAt = 0;
    really = 1000;
    setMotion();
  }
  /** At full speed the page says how fast that is, once a second. */
  function countMoves(now) {
    if (!fullSpeed.checked || !playing || game.over) return void (countedAt = 0);
    if (countedAt && now - countedAt < 1000) return;
    if (countedAt) {
      really = Math.round((1000 * (moves - counted)) / (now - countedAt));
      speedText.textContent = really + " moves a second";
    }
    countedAt = now;
    counted = moves;
  }

  /**
   * A tile slides, and then a new one pops up. Both have to fit between two moves, less the picture that the game needs to
   * put the tiles where they come from. Above 30 moves a second there is no time for that. For the visitor's own moves
   * everything takes as long as in the original.
   */
  function setMotion() {
    var room = playing ? 1000 / speed - 17 : 300, slide = Math.min(room < 60 ? room : 0.6 * room, 100);
    document.body.classList.toggle("bot-still", !animations.checked || (playing && (fullSpeed.checked || speed > 30)));
    document.body.style.setProperty("--bot-slide", Math.max(slide, 0) + "ms");
    document.body.style.setProperty("--bot-pop", Math.max(Math.min(room - slide, 200), 0) + "ms");
  }

  function begin() {
    button = document.getElementById("bot-button");
    slider = document.getElementById("bot-speed");
    fullSpeed = document.getElementById("bot-full-speed");
    animations = document.getElementById("bot-animations");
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
    slider.addEventListener("input", setSpeed);
    fullSpeed.addEventListener("change", setSpeed);
    animations.addEventListener("change", setMotion);
    setSpeed();
    say();
    last = performance.now();
    window.requestAnimationFrame(frame);
  }

  window.bot = { board: boardNow, moves: function () { return moves; } }; // for the tests
})();
