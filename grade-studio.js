/*
 * Grade Studio
 * Lewis & Clark Law School, Boley Law Library
 *
 * Drafts letter grades from anonymous exam totals so that the class average
 * stays at or below the school's maximum grade average (3.30 or 3.50).
 * The professor reviews every grade and can change any of them.
 *
 * This file has two parts:
 *   1. The grading engine: plain functions with no page code. It runs in a
 *      browser or in Node (see tests/engine.test.js).
 *   2. The page: builds the screen, reads pasted scores, draws the chart and
 *      roster, and exports a CSV.
 *
 * Nothing here sends data anywhere. Scores stay in the browser window.
 * The Gemini skill loads this file pinned to one commit with a Subresource
 * Integrity hash, so a changed copy of this file will not run.
 */

/* ======================================================================
 * Part 1. Grading engine
 * ====================================================================== */

const GradeStudioEngine = (() => {
  /**
   * The Lewis & Clark grade scale, best first. A student's grade is stored
   * as an index into this list, so a LOWER index means a BETTER grade.
   */
  const GRADES = [
    { letter: 'A+', points: 4.33 },
    { letter: 'A', points: 4.0 },
    { letter: 'A−', points: 3.67 },
    { letter: 'B+', points: 3.33 },
    { letter: 'B', points: 3.0 },
    { letter: 'B−', points: 2.67 },
    { letter: 'C+', points: 2.33 },
    { letter: 'C', points: 2.0 },
    { letter: 'C−', points: 1.67 },
    { letter: 'D+', points: 1.33 },
    { letter: 'D', points: 1.0 },
    { letter: 'D−', points: 0.67 },
    { letter: 'F', points: 0 },
  ];
  const WORST = GRADES.length - 1;
  const points = (gradeIndex) => GRADES[gradeIndex].points;

  /** Default settings when a class is loaded. */
  const DEFAULT_SETTINGS = {
    maxAverage: 3.3, // the school's maximum grade average for the course
    keepTiesTogether: true, // students with the same total get the same grade
    closeScoreGap: 0, // students within this many points stay together (0 = off)
    highestGrade: 0, // best grade the draft may give (index into GRADES; 0 = A+)
    lowestGrade: GRADES.length - 1, // worst grade the draft may give (12 = F)
    setGrades: {}, // grades the professor fixed by exam ID, e.g. { "4102": 3 } for B+
    gradeLimits: {}, // at most this many students may get a grade, e.g. { 0: 3 } for "only 3 A+"
  };

  /**
   * How strongly the first draft follows each student's distance from the
   * class mean. A student one standard deviation above the mean starts
   * 0.55 grade points above the maximum average.
   */
  const SPREAD = 0.55;

  /** Small tolerance for comparing decimal numbers. */
  const EPS = 1e-9;

  /** Students sorted from highest total to lowest. Equal totals keep their original order. */
  function byScore(students) {
    return [...students].sort((a, b) => b.total - a.total || a.order - b.order);
  }

  /** Average grade points of the class. */
  function averagePoints(students) {
    return students.reduce((sum, s) => sum + points(s.grade), 0) / students.length;
  }

  /** The grade whose points are nearest to a number. On a tie, the better grade wins. */
  function nearestGrade(value) {
    let best = 0;
    for (let i = 1; i < GRADES.length; i++) {
      if (Math.abs(points(i) - value) < Math.abs(points(best) - value)) best = i;
    }
    return best;
  }

  /**
   * Splits the class into groups that must share one grade, highest scores first.
   * A student joins the group above when:
   *   - "Keep ties together" is on and their total equals the previous student's, or
   *   - "Keep close scores together" is set and they are within that many points
   *     of the previous student.
   * Each group's total is the average total of its members.
   */
  function groupStudents(students, settings) {
    const groups = [];
    let previousTotal = null;
    for (const student of byScore(students)) {
      const current = groups[groups.length - 1];
      const tied = settings.keepTiesTogether && previousTotal === student.total;
      const close = settings.closeScoreGap > 0 && previousTotal - student.total < settings.closeScoreGap - EPS;
      if (current && (tied || close)) {
        current.students.push(student);
        current.sum += student.total;
        current.total = current.sum / current.students.length;
      } else {
        groups.push({ total: student.total, sum: student.total, students: [student], grade: student.grade, target: 0 });
      }
      previousTotal = student.total;
    }
    return groups;
  }

  /**
   * Drafts a grade for every student. Sets student.grade on each one.
   *
   * Students whose grade the professor fixed (settings.setGrades) keep that
   * grade. Everyone else is drafted so the WHOLE class still stays at or under
   * the maximum: the fixed students' grade points come out of the class's
   * budget first.
   */
  function draftGrades(students, settings) {
    const setGrades = settings.setGrades || {};
    const fixed = students.filter((s) => Object.prototype.hasOwnProperty.call(setGrades, s.id));
    for (const s of fixed) s.grade = setGrades[s.id];
    const others = students.filter((s) => !fixed.includes(s));
    if (!others.length) return;
    if (!fixed.length) return draftFree(students, settings);
    const budget = settings.maxAverage * students.length - fixed.reduce((sum, s) => sum + points(s.grade), 0);
    // Fixed students use up their grade's limit first.
    const gradeLimits = {};
    for (const [g, max] of Object.entries(settings.gradeLimits || {})) {
      gradeLimits[g] = Math.max(0, max - fixed.filter((s) => s.grade === +g).length);
    }
    draftFree(others, { ...settings, maxAverage: budget / others.length, gradeLimits });
  }

  /**
   * Drafts grades for students with no fixed grade.
   *
   * Step 1. First draft. Each group gets a target in grade points:
   *           maxAverage + 0.55 × (group total − class mean) / standard deviation,
   *         kept between 0 and 4.33, then rounded to the nearest grade. A group
   *         never gets a better grade than the group above it.
   *
   * Step 2. If the class average is over the maximum, lower grades one step at
   *         a time. Each step lowers the group where the move costs least: the
   *         smallest increase in squared distance from the group's target, per
   *         grade point removed. A higher score never ends up with a lower grade.
   *
   * Step 3. If there is room under the maximum, raise grades one step at a time
   *         while the average stays at or below it. Each step prefers the move
   *         that uses the most room; on a tie, the one closest to its target.
   *
   * Both loops stop after 500 steps as a safety limit. No grade goes above
   * settings.highestGrade or below settings.lowestGrade (for example, "no A+").
   *
   * settings.gradeLimits caps how many students may get a grade ("only 3 A+").
   * After the first draft, a grade over its limit moves its lowest-scoring group
   * down one step until it fits, and neither loop moves a group into a grade that
   * would go over its limit. A group of tied students moves as one, so a tie can
   * leave fewer than the limit (four students tied for the top with "only 3 A+"
   * all get an A).
   */
  function draftFree(students, settings) {
    const highest = settings.highestGrade ?? 0;
    const lowest = settings.lowestGrade ?? WORST;
    const groups = groupStudents(students, settings);
    const n = students.length;
    const mean = students.reduce((sum, s) => sum + s.total, 0) / n;
    const sd = Math.sqrt(students.reduce((sum, s) => sum + (s.total - mean) ** 2, 0) / n) || 1;

    // Step 1: first draft.
    groups.forEach((group, i) => {
      group.target = Math.max(0, Math.min(4.33, settings.maxAverage + (SPREAD * (group.total - mean)) / sd));
      group.grade = Math.min(lowest, Math.max(highest, nearestGrade(group.target)));
      if (i > 0) group.grade = Math.max(group.grade, groups[i - 1].grade);
    });

    const limits = settings.gradeLimits || {};
    const countAt = (gradeIndex) => groups.reduce((n, g) => n + (g.grade === gradeIndex ? g.students.length : 0), 0);
    const fits = (group, gradeIndex) => limits[gradeIndex] === undefined || countAt(gradeIndex) + group.students.length <= limits[gradeIndex];

    // Grade limits: move the lowest-scoring group out of any grade that has too many students.
    for (let g = highest; g < lowest; g++) {
      while (limits[g] !== undefined && countAt(g) > limits[g]) {
        const last = [...groups].reverse().find((group) => group.grade === g);
        last.grade = g + 1;
      }
    }

    const totalPoints = () => groups.reduce((sum, g) => sum + g.students.length * points(g.grade), 0);
    const limit = settings.maxAverage * n;
    // How far a group would be from its target at a given grade (squared, weighted by group size).
    const miss = (group, gradeIndex) => group.students.length * (points(gradeIndex) - group.target) ** 2;

    // Step 2: lower grades until the average is at or under the maximum.
    let steps = 0;
    while (totalPoints() > limit + EPS && steps++ < 500) {
      let best = null;
      groups.forEach((group, i) => {
        const below = groups[i + 1];
        const canLower = group.grade < lowest && (!below || group.grade + 1 <= below.grade) && fits(group, group.grade + 1);
        if (!canLower) return;
        const pointsRemoved = group.students.length * (points(group.grade) - points(group.grade + 1));
        const costPerPoint = (miss(group, group.grade + 1) - miss(group, group.grade)) / pointsRemoved;
        if (!best || costPerPoint < best.costPerPoint) best = { group, costPerPoint };
      });
      if (!best) break;
      best.group.grade++;
    }

    // Step 3: raise grades while there is room under the maximum.
    steps = 0;
    while (steps++ < 500) {
      const room = limit - totalPoints();
      let best = null;
      groups.forEach((group, i) => {
        const above = groups[i - 1];
        const canRaise = group.grade > highest && (!above || above.grade <= group.grade - 1) && fits(group, group.grade - 1);
        if (!canRaise) return;
        const pointsAdded = group.students.length * (points(group.grade - 1) - points(group.grade));
        if (pointsAdded > room + EPS) return;
        const cost = miss(group, group.grade - 1) - miss(group, group.grade);
        if (!best || pointsAdded > best.pointsAdded || (pointsAdded === best.pointsAdded && cost < best.cost)) {
          best = { group, pointsAdded, cost };
        }
      });
      if (!best) break;
      best.group.grade--;
    }

    for (const group of groups) for (const student of group.students) student.grade = group.grade;
  }

  /**
   * Things a professor should look at. Returns a Map from student.order to
   * [label, needsReview]. Later checks overwrite earlier ones for the same student.
   *   - Tied score: same total as another student (shown softly).
   *   - Split tie: same total but different grades (needs review).
   *   - Score inversion: a higher total has a lower grade than the next student.
   *   - Near cutoff: the next student down is in a different grade but within
   *     2.5% of the score range (at least 0.5 points). The label names the grade just above.
   */
  function findFlags(students) {
    const sorted = byScore(students);
    const flags = new Map();
    const range = sorted[0].total - sorted[sorted.length - 1].total;
    const closeEnough = Math.max(0.5, range * 0.025);

    const byTotal = new Map();
    for (const s of sorted) {
      if (!byTotal.has(s.total)) byTotal.set(s.total, []);
      byTotal.get(s.total).push(s);
    }
    byTotal.forEach((same) => {
      if (same.length < 2) return;
      const split = new Set(same.map((s) => s.grade)).size > 1;
      for (const s of same) flags.set(s.order, [split ? 'Split tie' : 'Tied score', split]);
    });

    for (let i = 0; i < sorted.length - 1; i++) {
      const higher = sorted[i];
      const lower = sorted[i + 1];
      if (higher.total > lower.total && higher.grade > lower.grade) {
        flags.set(higher.order, ['Score inversion', true]);
        flags.set(lower.order, ['Score inversion', true]);
      } else if (higher.grade !== lower.grade && higher.total - lower.total <= closeEnough) {
        flags.set(lower.order, [`Near cutoff: ${+(higher.total - lower.total).toFixed(2)} pts below ${GRADES[higher.grade].letter}`, true]);
      }
    }
    return flags;
  }

  /**
   * Error codes shown to professors, for support: GS-101 Gemini couldn't make the app, GS-102 a spreadsheet
   * couldn't be read, GS-201 the grading code couldn't load, GS-202 the scores failed their fingerprint check,
   * GS-203 the engine failed its self-test, GS-204 scores typed in the chat failed their fingerprint check.
   *
   * Runs the engine on a fixed class and checks the result. If this ever
   * fails, the page refuses to draft grades.
   */
  const SELF_TEST_TOTALS = [96, 91, 87, 84, 81, 78, 75, 72, 69, 69, 65, 61, 57, 53, 49, 45, 39, 31];
  const SELF_TEST_EXPECTED = '0,1,1,2,2,2,2,3,3,3,3,4,4,4,5,5,6,6'; // A+, A, A, A−, … C+
  function selfTest() {
    const students = SELF_TEST_TOTALS.map((total, order) => ({ id: 'T' + order, total, grade: 4, order }));
    draftGrades(students, DEFAULT_SETTINGS);
    return students.map((s) => s.grade).join(',') === SELF_TEST_EXPECTED;
  }

  return { GRADES, DEFAULT_SETTINGS, points, byScore, averagePoints, nearestGrade, groupStudents, draftGrades, findFlags, selfTest };
})();

/* ======================================================================
 * Part 1b. Reading pasted scores (also plain functions, no page code)
 * ====================================================================== */

const GradeStudioInput = (() => {
  const ID_NAMES = ['final exam id', 'exam id', 'exam number', 'anonymous id', 'exam no', 'exam #', 'id'];
  const TOTAL_NAMES = ['total', 'total points', 'final total', 'points', 'score'];

  /** Splits pasted spreadsheet text into rows of cells. Handles tabs or commas and quoted cells. */
  function parseTable(text) {
    text = text.replace(/^﻿/, '');
    const firstLine = text.split('\n')[0];
    const tabs = (firstLine.match(/\t/g) || []).length;
    const commas = (firstLine.match(/,/g) || []).length;
    const separator = tabs > commas ? '\t' : ',';

    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
        } else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === separator) { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); rows.push(row); row = []; cell = '';
      } else cell += c;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows.map((r) => r.map((s) => s.trim()));
  }

  /**
   * Typed lines with no header, one "exam-ID score" per line (spaces, commas
   * or semicolons between them), become a two-column table with a header.
   * Anything else is read as a spreadsheet paste.
   */
  function readPaste(text) {
    // "4001 88, 4002 76; 4003 93" (pairs separated by commas or semicolons) → one pair per line.
    const chunks = text.split(/[\r\n,;]+/).filter((s) => s.trim());
    if (chunks.length > 1 && chunks.every((s) => /^\s*[^\s,;:]+\s*[:\s]\s*-?\d+(\.\d+)?\s*$/.test(s))) {
      text = chunks.map((s) => s.trim().replace(/\s*:\s*/, ' ')).join('\n');
    }
    const lines = text.split(/\r?\n/).filter((s) => s.trim());
    const bare = lines.every((s) => /^\s*[^\s,;]+[\s,;]+-?\d+(\.\d+)?\s*$/.test(s));
    if (bare) return parseTable('Exam ID\tTotal\n' + lines.map((s) => s.trim().split(/[\s,;]+/).join('\t')).join('\n'));
    if (!/[\t,]/.test(text) && lines.length > 1) {
      const spaced = spacedColumns(lines);
      if (spaced) return spaced;
    }
    return parseTable(text);
  }

  /** Header names normalized for matching: lower case, single spaces, no trailing "." ":" or "#" clutter. */
  const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').replace(/[.:]+$/, '').trim();

  /**
   * Columns separated by spaces instead of tabs (for example when tabs were lost in copying):
   * "Exam No.  Q1  Total" / "91000  20  78.5". Multi-word header names stay together.
   * Used only when every row has as many columns as the header; otherwise returns null.
   */
  function spacedColumns(lines) {
    const multi = [...ID_NAMES, ...TOTAL_NAMES].filter((n) => n.includes(' ')).sort((a, b) => b.length - a.length);
    let head = lines[0].trim().replace(/\s+/g, ' ');
    const kept = [];
    for (const name of multi) {
      head = head.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\#]/g, '\\$&') + '\\.?(?=\\s|$)', 'ig'), (m) => { kept.push(m); return `\u0001${kept.length - 1}\u0001`; });
    }
    const header = head.split(' ').map((h) => h.replace(/\u0001(\d+)\u0001/g, (_, i) => kept[+i]));
    const rows = lines.slice(1).map((s) => s.trim().split(/\s+/));
    if (header.length < 2 || !rows.every((r) => r.length === header.length)) return null;
    return [header, ...rows];
  }

  /** The header row: the first of 20 rows naming both an ID and a total column, else the first row with two cells. */
  function findHeader(rows) {
    for (let i = 0; i < Math.min(20, rows.length); i++) {
      const lower = rows[i].map(norm);
      if (lower.some((x) => ID_NAMES.includes(x)) && lower.some((x) => TOTAL_NAMES.includes(x))) return i;
    }
    return rows.findIndex((r) => r.filter(Boolean).length >= 2);
  }

  /** Index of the first column whose header matches one of the names, in order of preference. */
  function findColumn(header, names) {
    for (const name of names) {
      const i = header.findIndex((x) => norm(x) === name);
      if (i >= 0) return i;
    }
    return -1;
  }

  /**
   * Turns table rows into [examId, total] pairs, or a list of problems.
   * Refuses missing IDs, missing or non-number totals, duplicate IDs, names or
   * emails in the ID column, and a Total column where every value is the same.
   */
  function readScores(rows, sourceName) {
    const h = findHeader(rows);
    const header = rows[h] || [];
    const idCol = findColumn(header, ID_NAMES);
    const totalCol = findColumn(header, TOTAL_NAMES);
    if (h < 0 || idCol < 0 || totalCol < 0) {
      return { problems: ['Grade Studio needs two columns: Exam ID (anonymous exam numbers) and Total.'] };
    }

    const problems = [];
    const seen = new Map();
    const scores = [];
    rows.slice(h + 1).forEach((r, j) => {
      const line = h + j + 2; // spreadsheet row number
      const id = (r[idCol] || '').trim();
      const total = (r[totalCol] || '').trim();
      if (!id && !total) return;
      if (!id) return problems.push(`Row ${line} has no exam number.`);
      if (total === '') return problems.push(`Exam ${id} (row ${line}) has no total.`);
      if (!Number.isFinite(+total)) return problems.push(`Exam ${id} (row ${line}) has "${total}" as its total. Totals need to be numbers.`);
      if (seen.has(id)) return problems.push(`Exam ${id} is listed twice (rows ${seen.get(id)} and ${line}).`);
      seen.set(id, line);
      scores.push([id, +total]);
    });

    if (scores.some(([id]) => /@|^[a-z]+[ ,]+[a-z]+$/i.test(id))) problems.unshift('Grade Studio only works with anonymous exam numbers, not student names. Please use a version with exam numbers instead.');
    if (!scores.length && !problems.length) problems.push('No students were found under the Exam ID and Total headings.');
    if (scores.length > 1 && new Set(scores.map((s) => s[1])).size < 2) problems.push(`Every total is ${scores[0][1]}. Please check you copied the Total column.`);
    return problems.length ? { problems } : { scores };
  }

  /**
   * Fingerprint (32-bit FNV-1a, hex) of the class data Gemini put in the page.
   * The skill's Python prints the same fingerprint, so a changed score, ID or
   * missing row is caught before anything is drafted.
   */
  /** Typed score lines with spacing evened out (trimmed, runs of spaces or tabs as one space, no blank lines). */
  function typedKey(text) {
    return String(text).split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, ' ')).filter(Boolean).join('\n');
  }

  function fingerprint(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return (h >>> 0).toString(16);
  }

  return { parseTable, readPaste, findHeader, findColumn, readScores, fingerprint, typedKey };
})();

if (typeof module !== 'undefined') module.exports = { ...GradeStudioEngine, ...GradeStudioInput };

/* ======================================================================
 * Part 2. The page
 * ====================================================================== */

if (typeof document !== 'undefined') (() => {
  const { GRADES, DEFAULT_SETTINGS, points, byScore, averagePoints, groupStudents, draftGrades, findFlags, selfTest } = GradeStudioEngine;
  const { readPaste, readScores, fingerprint, typedKey } = GradeStudioInput;
  const $ = (selector) => document.querySelector(selector);
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const gradeColor = (i) => 'var(--g' + 'AAABBBCCCDDDF'[i] + ')'; // A/B/C/D/F colors set in the page's styles

  // ---- Screen layout. Styling lives in the page that loads this file. ----
  document.getElementById('boot')?.remove();
  document.body.insertAdjacentHTML('afterbegin', `
<header>
  <svg viewBox="0 0 172 236" width="23" height="32" aria-hidden="true"><g transform="translate(0 236) scale(1 -1)"><path fill="currentColor" d="M0 170 c0 -53 0 -68 1 -76 6 -39 30 -71 64 -88 16 -7 17 -7 8 3 -14 14 -23 29 -27 46 -1 7 -1 16 -2 94 l0 87 -22 0 -22 0 0 -66z"/><path fill="#f47721" d="M50 156 c0 -80 0 -80 2 -74 3 6 4 8 8 13 11 11 30 12 52 2 19 -8 37 -6 51 5 10 8 9 4 9 73 l0 61 -61 0 -61 0 0 -80z M171 106 c0 -3 -6 -15 -11 -20 -13 -14 -32 -16 -57 -8 -19 7 -35 5 -45 -5 -7 -6 -7 -7 -5 -16 2 -11 2 -11 5 -5 8 17 26 22 50 14 33 -11 56 -3 61 22 2 8 3 19 3 19 -1 0 -1 -1 -1 -1z M154 53 c-13 -14 -29 -16 -50 -7 -19 9 -35 8 -46 0 -7 -5 27 -46 36 -45 16 3 46 26 58 45 4 6 8 13 8 13 0 0 -3 -3 -6 -6z"/></g></svg>
  <div><b>Lewis &amp; Clark Law School</b><small>Boley Law Library</small></div>
  <a href="https://law.lclark.edu/academics/whats_what/grading_system_probation_and_dismissal/" target="_blank">Grading policy</a>
</header>
<main>
  <div class="ph">
    <div><h1 id="title">Grade Studio</h1><p id="meta" class="mf">Draft letter grades under the Lewis &amp; Clark maximum grade average.</p></div>
    <div id="top" class="row hide"><button id="undo" class="btn hide" title="Undo your last grade change">Undo</button><button id="reset" class="btn" title="Back to the default settings and a fresh draft">Reset</button><button id="export" class="btn pri">Export CSV</button></div>
  </div>

  <div id="errs" class="card note hide"><b>Grade Studio can't draft these grades yet</b><ul id="msg"></ul><button id="again" class="btn">Try again</button></div>

  <section id="load" class="card hide">
    <p class="ct">Add your exam scores</p>
    <p>Upload a spreadsheet: drag the file into Gemini's message box (or use the + button there) and send it. Or paste your scores here.</p>
    <p class="mf">To paste: in your spreadsheet, select the Exam ID and Total columns with their headers, copy, and paste below. Or type one exam ID and total per line. Anonymous exam numbers only. Pasted scores stay in this window.</p>
    <textarea id="paste" aria-label="Pasted rows" placeholder="Exam ID&#9;Total&#10;2001&#9;118.5"></textarea>
    <button id="usePaste" class="btn pri">Draft grades</button>
  </section>

  <section id="app" class="hide" style="display:grid;gap:16px">
    <div class="card ctrls">
      <div>
        <b>Maximum grade average</b>
        <p class="mf" style="margin:2px 0 0">3.30 for 1L, large and listed courses · 3.50 for others</p>
        <div class="row" style="margin-top:8px"><span class="tabs" id="pre"><button data-c="3.30">3.30</button><button data-c="3.50">3.50</button></span><input id="capn" type="number" step=".01" style="width:80px" aria-label="Maximum"></div>
        <input id="sl" type="range" min="2" max="4" step=".01" aria-label="Maximum slider">
        <div class="row mf" style="justify-content:space-between;margin:0;flex-wrap:nowrap"><span>2.00</span><span>4.00</span></div>
        <p id="note" class="note"></p>
      </div>
      <div><label class="row" style="justify-content:space-between"><b>Keep ties together</b><input id="ties" class="sw" type="checkbox" aria-label="Keep ties together"></label><p class="mf">Same total, same grade.</p></div>
      <div><label class="row" style="justify-content:space-between"><b>Keep close scores together</b><input id="closeOn" class="sw" type="checkbox" aria-label="Keep close scores together"></label><div id="gapRow" class="row" style="margin-top:8px"><span class="mf" style="margin:0">Within</span><input id="gap" type="number" min="0.5" max="20" step=".5" style="width:70px" aria-label="Points"><span id="gapUnit" class="mf" style="margin:0">points</span></div><p id="gapOff" class="mf">Off.</p></div>
      <div><b>Grade range</b><div class="row" style="margin-top:8px"><select id="hi" aria-label="Highest grade"></select><span class="mf" style="margin:0">to</span><select id="lo" aria-label="Lowest grade"></select></div></div>
    </div>
    <p id="asked" class="mf"></p>
    <p id="askwarn" class="note"></p>

    <div class="stats">
      <div class="card stat" style="--s:var(--gB)"><div class="k">Students</div><div id="n" class="v"></div><p id="rng" class="mf"></p></div>
      <div id="st" class="card stat"><div class="k">Draft average</div><div id="avg" class="v">0.00</div><p id="stt" class="mf"></p></div>
      <div id="fc" class="card stat"><div class="k">Needs review</div><div id="nf" class="v"></div><p id="nft" class="mf"></p></div>
    </div>

    <div class="card"><div class="ph"><div><p class="ct">Distribution</p><p id="cap" class="mf"></p></div><div id="ctype" class="tabs" role="group" aria-label="Chart type"><button data-t="dots">Dots</button><button data-t="bars">Bars</button></div></div><div id="cw"></div><div id="counts" class="counts"></div></div>

    <div class="card">
      <div class="ph"><div><p class="ct">Roster</p><p class="mf">Highest score first. Ties change together.</p></div></div>
      <p id="edits" class="note"></p>
      <table><thead><tr><th>Exam ID</th><th class="num">Total</th><th>Grade</th></tr></thead><tbody id="rows"></tbody></table>
    </div>

    <p class="mf">Boley Law Library @ Lewis &amp; Clark Law School</p>
  </section>
</main>`);

  // ---- Settings Gemini wrote into the page ----
  /**
   * The page Gemini makes may hold one line of settings the professor asked for:
   *   const SET = { "maxAverage": 3.3, "keepTiesTogether": true, "closeScoreGap": 0,
   *                 "highestGrade": "A", "lowestGrade": "C", "setGrades": { "4102": "B+" },
   *                 "gradeLimits": { "A+": 3 } };
   * Every key is optional. Anything that can't be used is listed on screen, never guessed.
   * These settings never change a score, only how grades are drafted.
   *
   * Professors often say "curve" or "target" for the maximum average, so those words (and a few
   * like them) are read as maxAverage. "chart": "bars" shows a bar chart instead of dots.
   * "course": "Contracts I" only adds the course name to the title.
   */
  const MAX_AVERAGE_WORDS = ['maxaverage', 'maximumaverage', 'max', 'maximum', 'curve', 'target', 'targetaverage', 'average', 'cap', 'maxavg'];
  const gradeIndex = (letter) => GRADES.findIndex((g) => g.letter === String(letter).trim().toUpperCase().replace('-', '−'));
  function readPageSettings() {
    const raw = typeof SET !== 'undefined' && SET && typeof SET === 'object' ? SET : {};
    const out = {};
    const ignored = [];
    const asked = [];
    let chart = null;
    let course = '';
    for (const [rawKey, value] of Object.entries(raw)) {
      const key = MAX_AVERAGE_WORDS.includes(rawKey.toLowerCase().replace(/[^a-z]/g, '')) ? 'maxAverage' : rawKey;
      if (key === 'maxAverage' && 'maxAverage' in out && +value === out.maxAverage) continue; // same number said twice
      if (key === 'course' && typeof value === 'string' && value.trim().length <= 80) { course = value.trim(); continue; } // shown in the title only
      if (key === 'chart' && /^(bar|bars|bar chart|histogram)$/i.test(String(value).trim())) { chart = 'bars'; asked.push('bar chart'); }
      else if (key === 'chart' && /^(dot|dots|ladder)$/i.test(String(value).trim())) chart = 'dots';
      else if (key === 'maxAverage' && Number.isFinite(+value) && +value >= 0 && +value <= 4.33) { out.maxAverage = +value; if (Math.abs(+value - DEFAULT_SETTINGS.maxAverage) > 1e-9) asked.push(`maximum average ${(+value).toFixed(2)}`); }
      else if (key === 'keepTiesTogether' && typeof value === 'boolean') { out.keepTiesTogether = value; if (!value) asked.push('ties not kept together'); }
      else if (key === 'closeScoreGap' && Number.isFinite(+value) && +value >= 0 && +value <= 20) { out.closeScoreGap = +value; if (+value) asked.push(`scores within ${+value} points kept together`); }
      else if (key === 'highestGrade' && gradeIndex(value) >= 0) { out.highestGrade = gradeIndex(value); if (out.highestGrade > 0) asked.push(`no grade above ${GRADES[out.highestGrade].letter}`); }
      else if (key === 'lowestGrade' && gradeIndex(value) >= 0) { out.lowestGrade = gradeIndex(value); if (out.lowestGrade < GRADES.length - 1) asked.push(`no grade below ${GRADES[out.lowestGrade].letter}`); }
      else if (key === 'gradeLimits' && value && typeof value === 'object') {
        out.gradeLimits = {};
        for (const [letter, max] of Object.entries(value)) {
          if (gradeIndex(letter) >= 0 && Number.isInteger(+max) && +max >= 0) { out.gradeLimits[gradeIndex(letter)] = +max; asked.push(`at most ${+max} ${GRADES[gradeIndex(letter)].letter}`); }
          else ignored.push(`${letter}: ${JSON.stringify(max)}`);
        }
      } else if (key === 'setGrades' && value && typeof value === 'object') {
        out.setGrades = {};
        for (const [id, letter] of Object.entries(value)) {
          if (gradeIndex(letter) >= 0) { out.setGrades[String(id).trim()] = gradeIndex(letter); asked.push(`${id} set to ${GRADES[gradeIndex(letter)].letter}`); }
          else ignored.push(`${id}: "${letter}" isn't a grade`);
        }
      } else ignored.push(`${key}: ${JSON.stringify(value)}`);
    }
    if (out.highestGrade > (out.lowestGrade ?? GRADES.length - 1)) { ignored.push('the grade range is upside down'); delete out.highestGrade; delete out.lowestGrade; }
    return { settings: out, asked, ignored, chart, course };
  }
  const PAGE = readPageSettings();

  // ---- State ----
  /** The loaded class and current settings. Each student: { id, total, grade, order }. */
  const state = { ...DEFAULT_SETTINGS, ...PAGE.settings, students: [], handEdited: false };
  const settings = () => ({
    maxAverage: state.maxAverage, keepTiesTogether: state.keepTiesTogether, closeScoreGap: state.closeScoreGap,
    highestGrade: state.highestGrade, lowestGrade: state.lowestGrade, setGrades: state.setGrades, gradeLimits: state.gradeLimits,
  });
  const START_TEXT = $('#meta').textContent;
  let sliderTimer = null;
  let chartRows = null; // grade rows in the dot chart, for dragging: { best, worst, rowHeight }
  let drawnWidth = 0; // chart width last drawn, to redraw when the window is resized
  let lastGap = 1; // points used when "Keep close scores together" is switched on
  if (PAGE.course) $('#title').textContent = 'Grade Studio · ' + PAGE.course;
  let chartType = PAGE.chart || 'dots'; // 'dots' (one dot per student) or 'bars' (students per grade)

  const showEditNote = (text) => { $('#edits').textContent = text; };

  /**
   * Why students share a grade: for each student in a group of two or more, a short reason
   * ("tied at 88" or "within 1 pt") and the group's size. Used in the Roster, the hover card and the edit note.
   */
  function groupReasons() {
    const reasons = new Map();
    for (const group of groupStudents(state.students, settings())) {
      if (group.students.length < 2) continue;
      const totals = group.students.map((s) => s.total);
      const tied = totals.every((t) => t === totals[0]);
      const reason = tied ? `tied at ${totals[0]}` : `scores ${Math.min(...totals)} to ${Math.max(...totals)}, within ${state.closeScoreGap} pt${state.closeScoreGap === 1 ? '' : 's'}`;
      for (const s of group.students) reasons.set(s.order, { reason, size: group.students.length, tied });
    }
    return reasons;
  }

  // Undo for hand edits (Roster menus and dragging dots). Changing a setting redrafts and clears it.
  let undoStack = [];
  const pushUndo = () => {
    undoStack.push({ grades: state.students.map((s) => s.grade), handEdited: state.handEdited, note: $('#edits').textContent });
    $('#undo').classList.remove('hide');
  };
  const clearUndo = () => { undoStack = []; $('#undo').classList.add('hide'); };

  /** Redrafts all grades from the settings. Hand edits are replaced, and the professor is told. */
  function redraft() {
    clearUndo();
    if (state.handEdited) {
      state.handEdited = false;
      showEditNote('Settings changed, so your hand edits were replaced.');
    }
    draftGrades(state.students, settings());
    render();
  }

  function setMaxAverage(value) {
    state.maxAverage = Math.max(0, Math.min(4.33, +value || 0));
    redraft();
  }

  // ---- Drawing the screen ----
  function render() {
    const average = averagePoints(state.students);
    const over = average > state.maxAverage + 1e-9;
    const flags = findFlags(state.students);
    const needsReview = (s) => (flags.get(s.order) || [])[1];
    const reviewCount = state.students.filter(needsReview).length;
    const sorted = byScore(state.students);
    const counts = GRADES.map((_, i) => state.students.filter((s) => s.grade == i).length);

    $('#n').textContent = state.students.length;
    $('#rng').textContent = `Scores ${sorted[sorted.length - 1].total} to ${sorted[0].total}`;
    // Over the maximum by less than 0.005 would round to the maximum itself ("3.30 / Over the 3.30 maximum"),
    // so show as many decimals as it takes to see the difference, and say it is only slightly over.
    let shownAverage = average.toFixed(2);
    for (let d = 3; over && d <= 6 && +shownAverage <= state.maxAverage; d++) shownAverage = average.toFixed(d);
    $('#avg').textContent = shownAverage;
    $('#st').className = 'card stat ' + (over ? 'over' : 'ok');
    $('#stt').textContent = (over ? (average - state.maxAverage < 0.005 ? 'Slightly over' : 'Over') : 'Within') + ` the ${state.maxAverage.toFixed(2)} maximum`;
    $('#nf').textContent = reviewCount;
    $('#nft').textContent = reviewCount ? 'Flagged in the roster' : 'Nothing flagged';
    $('#fc').className = 'card stat' + (reviewCount ? ' over' : '');

    $('#sl').value = state.maxAverage;
    $('#sl').style.setProperty('--p', Math.min(100, Math.max(0, (state.maxAverage - 2) * 50)) + '%');
    $('#capn').value = state.maxAverage.toFixed(2);
    $('#ties').checked = state.keepTiesTogether;
    $('#closeOn').checked = state.closeScoreGap > 0;
    $('#gapRow').classList.toggle('hide', !(state.closeScoreGap > 0));
    $('#gapOff').classList.toggle('hide', state.closeScoreGap > 0);
    $('#gap').value = state.closeScoreGap || lastGap;
    $('#gapUnit').textContent = +$('#gap').value === 1 ? 'point' : 'points';
    document.querySelectorAll('#pre button').forEach((b) => b.classList.toggle('on', Math.abs(b.dataset.c - state.maxAverage) < 0.005));
    $('#note').textContent = state.maxAverage > 3.5 + 1e-9 ? 'Above the 3.50 ceiling: going over needs approval from the Associate Dean.' : '';
    const gradeOptions = (selected) => GRADES.map(({ letter }, i) => `<option value="${i}"${i == selected ? ' selected' : ''}>${letter}</option>`).join('');
    $('#hi').innerHTML = gradeOptions(state.highestGrade);
    $('#lo').innerHTML = gradeOptions(state.lowestGrade);
    const askedText = PAGE.asked.length ? 'Asked for in Gemini: ' + PAGE.asked.join('; ') + '.' : '';
    const ignoredText = PAGE.ignored.length ? 'Not used (not understood): ' + PAGE.ignored.join('; ') + '.' : '';
    const missing = Object.keys(state.setGrades).filter((id) => !state.students.some((s) => s.id === id));
    const missingText = missing.length ? ` No student with exam ID ${missing.join(', ')}.` : '';
    $('#asked').textContent = askedText;
    $('#askwarn').textContent = (ignoredText + missingText).trim();

    document.querySelectorAll('#ctype button').forEach((b) => b.classList.toggle('on', b.dataset.t === chartType));
    $('#cap').textContent = chartType === 'bars' ? 'Students per grade; hover a bar for details.' : 'Each dot is a student; ringed dots need review. Click a dot to find it in the Roster, or drag it up or down to change the grade.';
    $('#counts').classList.toggle('hide', chartType === 'bars');
    chartType === 'bars' ? drawBars() : drawChart(flags);
    drawnWidth = $('#cw').clientWidth;
    $('#counts').innerHTML = GRADES.map(({ letter }, i) =>
      `<div class="${counts[i] ? '' : 'z'}"><i style="background:${gradeColor(i)}"></i><b>${counts[i]}</b>${letter}</div>`).join('');

    // Each student's row, with a line between grades showing where the cutoff fell and the score gap there.
    const reasons = groupReasons();
    $('#rows').innerHTML = sorted.map((s, i) => {
      const isSet = Object.prototype.hasOwnProperty.call(state.setGrades, s.id);
      const group = reasons.get(s.order);
      const flag = flags.get(s.order) || (isSet ? ['Grade set by request', false] : null);
      const options = GRADES.map(({ letter, points: p }, i) => `<option value="${i}"${i == s.grade ? ' selected' : ''}>${letter} (${p.toFixed(2)})</option>`).join('');
      const badge = (flag ? `<span class="flag${flag[1] ? '' : ' soft'}">${escapeHtml(flag[0])}</span> ` : '') +
        (group && !group.tied ? `<span class="flag soft">Kept together: ${escapeHtml(group.reason)}</span>` : '');
      const above = sorted[i - 1];
      const cutoff = above && above.grade !== s.grade
        ? `<tr class="cut"><td colspan="3" style="padding:2px 12px;font-size:12px;color:var(--mf);background:var(--mu)">Cutoff ${GRADES[above.grade].letter} / ${GRADES[s.grade].letter}: ${above.total} to ${s.total} (${+(above.total - s.total).toFixed(2)}-pt gap)</td></tr>`
        : '';
      return `${cutoff}<tr data-o="${s.order}"><td>${escapeHtml(s.id)}</td><td class="num">${s.total}</td><td><select style="--c:${gradeColor(s.grade)}" data-o="${s.order}" aria-label="Grade for ${escapeHtml(s.id)}">${options}</select>${badge}</td></tr>`;
    }).join('');
  }

  /** The grade ladder: one row per grade, one dot per student placed by total points. */
  function drawChart(flags) {
    const sorted = byScore(state.students);
    const low = sorted[sorted.length - 1].total;
    const span = sorted[0].total - low || 1;
    const grades = sorted.map((s) => s.grade);
    // One empty row above and below the grades in use, so a dot can be dragged there.
    const best = Math.max(0, Math.min(...grades) - 1);
    const worst = Math.min(GRADES.length - 1, Math.max(...grades) + 1);
    const width = Math.max(420, $('#cw').clientWidth || 700);
    const left = 44;
    const rowHeight = 30;
    const height = (worst - best + 1) * rowHeight + 30;
    const x = (total) => left + 12 + ((total - low) / span) * (width - left - 24);
    const y = (grade) => (grade - best) * rowHeight + rowHeight / 2;
    chartRows = { best, worst, rowHeight };

    // Students with the same total and grade sit side by side instead of on top of each other.
    const key = (s) => s.total + '|' + s.grade;
    const stackSize = {};
    const stackSeen = {};
    sorted.forEach((s) => { stackSize[key(s)] = (stackSize[key(s)] || 0) + 1; });

    let svg = '';
    for (let g = best; g <= worst; g++) {
      svg += `<rect x="${left}" y="${y(g) - rowHeight / 2}" width="${width - left}" height="${rowHeight}" fill="${gradeColor(g)}" opacity=".1"/><text x="${left - 10}" y="${y(g) + 4}" text-anchor="end">${GRADES[g].letter}</text>`;
    }
    sorted.forEach((s) => {
      const flag = flags.get(s.order);
      const hot = flag && flag[1];
      const nth = (stackSeen[key(s)] = (stackSeen[key(s)] || 0) + 1);
      const offset = (nth - 1 - (stackSize[key(s)] - 1) / 2) * 13;
      svg += `<circle cx="${x(s.total) + offset}" cy="${y(s.grade)}" r="${hot ? 6.5 : 5.5}" fill="${gradeColor(s.grade)}" stroke="${hot ? 'var(--fg)' : 'var(--card)'}" stroke-width="${hot ? 2.5 : 1.5}" data-o="${s.order}" style="cursor:grab;touch-action:none" aria-label="${escapeHtml(s.id)}, ${s.total} points, ${GRADES[s.grade].letter}"></circle>`;
    });
    $('#cw').style.position = 'relative';
    $('#cw').innerHTML = `<div id="tip" role="tooltip" hidden style="position:absolute;z-index:2;pointer-events:none;min-width:170px;padding:10px 12px;border-radius:10px;border:1px solid var(--bd);background:var(--card);color:var(--fg);box-shadow:0 6px 20px #0002;font-size:13px;line-height:1.45"></div><svg viewBox="0 0 ${width} ${height}" style="width:100%;height:auto" role="img" aria-label="Grade ladder">${svg}<text x="${left + 12}" y="${height - 8}">${low}</text><text x="${(left + width) / 2}" y="${height - 8}" text-anchor="middle">Total points</text><text x="${width - 12}" y="${height - 8}" text-anchor="end">${sorted[0].total}</text></svg>`;
  }

  /** The bar chart: one bar per grade, as tall as the number of students with that grade. */
  function drawBars() {
    const counts = GRADES.map((_, i) => state.students.filter((s) => s.grade === i).length);
    const used = counts.map((n, i) => (n ? i : -1)).filter((i) => i >= 0);
    const best = Math.min(...used), worst = Math.max(...used);
    const width = Math.max(420, $('#cw').clientWidth || 700);
    const height = 240, top = 22, bottom = 30;
    const most = Math.max(...counts);
    const slot = width / (worst - best + 1);
    let svg = '';
    for (let g = best; g <= worst; g++) {
      const h = counts[g] ? Math.max(3, ((height - top - bottom) * counts[g]) / most) : 0;
      const x = (g - best) * slot + slot * 0.15;
      const y = height - bottom - h;
      svg += `<rect x="${x}" y="${y}" width="${slot * 0.7}" height="${h}" rx="4" fill="${gradeColor(g)}" data-g="${g}" style="cursor:pointer" aria-label="${GRADES[g].letter}: ${counts[g]} students"></rect>` +
        `<text x="${x + slot * 0.35}" y="${y - 6}" text-anchor="middle" style="fill:var(--fg);font-weight:600">${counts[g]}</text>` +
        `<text x="${x + slot * 0.35}" y="${height - 10}" text-anchor="middle">${GRADES[g].letter}</text>`;
    }
    $('#cw').style.position = 'relative';
    $('#cw').innerHTML = `<div id="tip" role="tooltip" hidden style="position:absolute;z-index:2;pointer-events:none;min-width:170px;padding:10px 12px;border-radius:10px;border:1px solid var(--bd);background:var(--card);color:var(--fg);box-shadow:0 6px 20px #0002;font-size:13px;line-height:1.45"></div><svg viewBox="0 0 ${width} ${height}" style="width:100%;height:auto" role="img" aria-label="Students per grade">${svg}</svg>`;
  }

  // ---- Showing, hiding and errors ----
  /** Switches between the paste box, the error box and the drafted class. */
  function showView(classLoaded, hasError) {
    $('#load').classList.toggle('hide', !!(classLoaded || hasError));
    $('#errs').classList.toggle('hide', !hasError);
    ['#app', '#top'].forEach((sel) => $(sel).classList.toggle('hide', !classLoaded));
    if (classLoaded) redraft();
  }

  /** Lists up to 12 problems. When stop is true, there is no Try again button. */
  function showProblems(list, stop) {
    $('#msg').innerHTML = list.slice(0, 12).map((x) => `<li>${escapeHtml(x)}</li>`).join('') + (list.length > 12 ? `<li>…and ${list.length - 12} more</li>` : '');
    $('#again').classList.toggle('hide', !!stop);
    showView(false, true);
  }

  /** Loads a class from table rows, or shows what is wrong with them. */
  function loadClass(rows, sourceName) {
    const result = readScores(rows, sourceName);
    if (result.problems) return showProblems(result.problems);
    const scores = result.scores;
    const zeros = scores.filter((s) => !s[1]).length;
    Object.assign(state, DEFAULT_SETTINGS, PAGE.settings, { handEdited: false });
    state.students = scores.map(([id, total], order) => ({ id, total, grade: 4, order }));
    showEditNote('');
    const sum = +scores.reduce((t, s) => t + s[1], 0).toFixed(2);
    const zeroNote = zeros ? `\n${zeros} total${zeros > 1 ? 's are' : ' is'} 0: check ${zeros > 1 ? 'they are real scores' : 'it is a real score'}.` : '';
    $('#meta').style.whiteSpace = 'pre-line';
    $('#meta').textContent = `Students: ${scores.length}\nTotal Points: ${sum}\nMake sure to verify these results.${zeroNote}`;
    showView(true);
  }

  /** Downloads the roster as a CSV: exam ID, total, grade and grade points. */
  function exportCsv() {
    const table = [['Final Exam ID', 'Total points', 'Assigned grade', 'Grade points'],
      ...byScore(state.students).map((s) => [s.id, s.total, GRADES[s.grade].letter.replace('−', '-'), points(s.grade).toFixed(2)])];
    const text = table.map((r) => r.map((x) => `"${String(x).replace(/"/g, '""')}"`).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'grade-distribution-draft.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---- Chart hover card ----
  /** Shows a student's details next to their dot: exam ID, total, grade, rank and any flag. Works on hover and tap. */
  function showTip(dot, clientX, clientY) {
    const student = state.students.find((s) => s.order == dot.dataset.o);
    if (!student) return;
    const flag = findFlags(state.students).get(student.order) ||
      (Object.prototype.hasOwnProperty.call(state.setGrades, student.id) ? ['Grade set by request', false] : null);
    const rank = 1 + state.students.filter((s) => s.total > student.total).length;
    const tied = state.students.filter((s) => s.total === student.total).length > 1;
    const { letter, points: p } = GRADES[student.grade];
    const group = groupReasons().get(student.order);
    const sorted = byScore(state.students);
    const below = sorted.find((s) => s.total < student.total && s.grade !== student.grade);
    const tip = $('#tip');
    tip.innerHTML = `<b style="font-size:14px">${escapeHtml(student.id)}</b><br>` +
      `${student.total} points · rank ${rank}${tied ? ' (tied)' : ''} of ${state.students.length}<br>` +
      `Grade <b>${letter}</b> (${p.toFixed(2)})` +
      (group ? `<br>Grouped with ${group.size - 1} other${group.size > 2 ? 's' : ''}: ${escapeHtml(group.reason)}` : '') +
      (below ? `<br><span style="color:var(--mf)">Next grade down (${GRADES[below.grade].letter}) starts at ${below.total}</span>` : '') +
      (flag ? `<br><span style="color:${flag[1] ? 'var(--wa)' : 'var(--mf)'}">${escapeHtml(flag[0])}</span>` : '');
    tip.hidden = false;
    const box = $('#cw').getBoundingClientRect();
    const x = clientX - box.left, y = clientY - box.top;
    const left = Math.min(Math.max(0, x + 14), box.width - tip.offsetWidth - 4);
    const top = y - tip.offsetHeight - 12 >= 0 ? y - tip.offsetHeight - 12 : y + 16;
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }
  /** Shows a grade's details next to its bar: how many students, their score range and how many need review. */
  function showBarTip(bar, clientX, clientY) {
    const g = +bar.dataset.g;
    const group = state.students.filter((s) => s.grade === g);
    if (!group.length) return;
    const flags = findFlags(state.students);
    const totals = group.map((s) => s.total);
    const review = group.filter((s) => (flags.get(s.order) || [])[1]).length;
    const tip = $('#tip');
    tip.innerHTML = `<b style="font-size:14px">${GRADES[g].letter}</b> (${GRADES[g].points.toFixed(2)})<br>` +
      `${group.length} student${group.length > 1 ? 's' : ''} · ${Math.round((100 * group.length) / state.students.length)}% of the class<br>` +
      `Scores ${Math.min(...totals)} to ${Math.max(...totals)}` +
      (review ? `<br><span style="color:var(--wa)">${review} need${review > 1 ? '' : 's'} review</span>` : '');
    tip.hidden = false;
    const box = $('#cw').getBoundingClientRect();
    const x = clientX - box.left, y = clientY - box.top;
    tip.style.left = Math.min(Math.max(0, x + 14), box.width - tip.offsetWidth - 4) + 'px';
    tip.style.top = (y - tip.offsetHeight - 12 >= 0 ? y - tip.offsetHeight - 12 : y + 16) + 'px';
  }
  const hideTip = () => { const tip = $('#tip'); if (tip) tip.hidden = true; };
  const pointAt = (e) => {
    const dot = e.target.closest('circle[data-o]'), bar = e.target.closest('rect[data-g]');
    dot ? showTip(dot, e.clientX, e.clientY) : bar ? showBarTip(bar, e.clientX, e.clientY) : hideTip();
  };
  $('#cw').addEventListener('mousemove', (e) => { if (!drag) pointAt(e); });
  $('#cw').addEventListener('mouseleave', hideTip);
  $('#cw').addEventListener('click', (e) => {
    if (dragged) { dragged = false; return; }
    pointAt(e);
    const dot = e.target.closest('circle[data-o]');
    if (dot) findInRoster(dot.dataset.o);
  });

  /** Scrolls the Roster to a student's row and highlights it for a moment. */
  function findInRoster(order) {
    const row = $(`#rows tr[data-o="${order}"]`);
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.style.transition = 'background .3s';
    row.style.background = 'color-mix(in oklab, var(--pri) 22%, var(--card))';
    setTimeout(() => { row.style.background = ''; }, 1600);
  }

  /** Sets a student's grade by hand. Everyone grouped with them (for example, tied) changes too. */
  function setGradeByHand(student, grade) {
    const group = groupStudents(state.students, settings()).find((g) => g.students.includes(student));
    const moved = group ? group.students : [student];
    const reason = groupReasons().get(student.order);
    pushUndo();
    for (const s of moved) s.grade = grade;
    state.handEdited = true;
    showEditNote((moved.length > 1 ? `Changed ${moved.length} students together to ${GRADES[grade].letter} (${reason.reason}). Turn off "Keep ties together" or "Keep close scores together" to change one at a time. ` : `Changed ${student.id} to ${GRADES[grade].letter}. `) +
      'Hand edits stay until you change a setting. Undo goes back one change.');
    render();
  }

  // Drag a dot up or down to another grade row. A small move still counts as a click.
  let drag = null;
  let dragged = false;
  const gradeAtPointer = (svg, clientY) => {
    const point = svg.createSVGPoint();
    point.x = 0;
    point.y = clientY;
    const local = point.matrixTransform(svg.getScreenCTM().inverse());
    const row = Math.floor(local.y / chartRows.rowHeight);
    return Math.max(chartRows.best, Math.min(chartRows.worst, chartRows.best + row));
  };
  $('#cw').addEventListener('pointerdown', (e) => {
    const dot = e.target.closest('circle[data-o]');
    if (!dot || chartType !== 'dots' || !chartRows) return;
    drag = { dot, startY: e.clientY, moving: false, student: state.students.find((s) => s.order == dot.dataset.o) };
    dot.setPointerCapture(e.pointerId);
  });
  $('#cw').addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.moving && Math.abs(e.clientY - drag.startY) < 6) return;
    drag.moving = true;
    const svg = drag.dot.ownerSVGElement;
    const grade = gradeAtPointer(svg, e.clientY);
    drag.dot.setAttribute('cy', (grade - chartRows.best) * chartRows.rowHeight + chartRows.rowHeight / 2);
    drag.dot.setAttribute('fill', gradeColor(grade));
    drag.grade = grade;
    const tip = $('#tip');
    tip.innerHTML = `<b>${escapeHtml(drag.student.id)}</b>: ${GRADES[drag.student.grade].letter} → <b>${GRADES[grade].letter}</b><br><span style="color:var(--mf)">Let go to change the grade</span>`;
    tip.hidden = false;
    const box = $('#cw').getBoundingClientRect();
    tip.style.left = Math.min(Math.max(0, e.clientX - box.left + 14), box.width - tip.offsetWidth - 4) + 'px';
    tip.style.top = Math.max(0, e.clientY - box.top - tip.offsetHeight - 12) + 'px';
  });
  const endDrag = () => {
    if (!drag) return;
    const { moving, grade, student } = drag;
    drag = null;
    hideTip();
    if (!moving) return;
    // The browser may send a click right after this pointerup; ignore that one click only.
    dragged = true;
    setTimeout(() => { dragged = false; }, 0);
    if (grade !== undefined && grade !== student.grade) setGradeByHand(student, grade);
    else render();
  };
  $('#cw').addEventListener('pointerup', endDrag);
  $('#cw').addEventListener('pointercancel', endDrag);

  // Redraw the chart when its width changes (the Canvas panel can open narrow and widen later).
  const redrawIfResized = () => {
    if (state.students.length && !drag && Math.abs($('#cw').clientWidth - drawnWidth) > 24) render();
  };
  window.addEventListener('resize', redrawIfResized);
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(redrawIfResized).observe($('#cw'));
  $('#ctype').onclick = (e) => { if (e.target.dataset.t) { chartType = e.target.dataset.t; render(); } };

  // ---- Controls ----
  $('#usePaste').onclick = () => {
    const text = $('#paste').value.trim();
    if (text) loadClass(readPaste(text), 'Pasted scores');
  };
  const newScores = () => { $('#meta').textContent = START_TEXT; showView(false); };
  $('#again').onclick = newScores;
  // Reset: back to the default settings (3.30, ties together, full grade range, no fixed grades) and a fresh draft.
  // The scores stay loaded. Requests made in Gemini are dropped too; ask Gemini again to bring them back.
  $('#undo').onclick = () => {
    const last = undoStack.pop();
    if (!last) return;
    state.students.forEach((s, i) => { s.grade = last.grades[i]; });
    state.handEdited = last.handEdited;
    showEditNote(last.note);
    if (!undoStack.length) $('#undo').classList.add('hide');
    render();
  };
  $('#reset').onclick = () => {
    Object.assign(state, DEFAULT_SETTINGS, { setGrades: {}, gradeLimits: {}, handEdited: false });
    PAGE.asked = [];
    PAGE.ignored = [];
    redraft();
    showEditNote('Reset to the default settings.');
  };
  $('#pre').onclick = (e) => { if (e.target.dataset.c) setMaxAverage(e.target.dataset.c); };
  $('#sl').oninput = (e) => {
    state.maxAverage = +e.target.value;
    e.target.style.setProperty('--p', (state.maxAverage - 2) * 50 + '%');
    $('#capn').value = state.maxAverage.toFixed(2);
    clearTimeout(sliderTimer);
    sliderTimer = setTimeout(redraft, 80);
  };
  $('#capn').onchange = (e) => { const n = parseFloat(e.target.value); isNaN(n) ? render() : setMaxAverage(n); };
  $('#ties').onchange = (e) => { state.keepTiesTogether = e.target.checked; redraft(); };
  // Keep close scores together: the switch turns it on with the last gap used (1 point at first); the box sets the gap.
  $('#closeOn').onchange = (e) => { state.closeScoreGap = e.target.checked ? lastGap : 0; redraft(); };
  $('#gap').onchange = (e) => {
    state.closeScoreGap = Math.max(0, Math.min(20, +e.target.value || 0));
    if (state.closeScoreGap > 0) lastGap = state.closeScoreGap;
    redraft();
  };
  $('#hi').onchange = (e) => { state.highestGrade = Math.min(+e.target.value, state.lowestGrade); redraft(); };
  $('#lo').onchange = (e) => { state.lowestGrade = Math.max(+e.target.value, state.highestGrade); redraft(); };
  // A hand edit changes the student's whole group (for example, everyone tied with them).
  $('#rows').onchange = (e) => {
    setGradeByHand(state.students.find((s) => s.order == e.target.dataset.o), +e.target.value);
  };
  $('#export').onclick = exportCsv;

  // ---- Start ----
  // DATA and DSUM come from the page Gemini made: the class, and its fingerprint from the skill's Python.
  function start() {
    if (!selfTest()) return showProblems(['Something went wrong opening Grade Studio. Please ask Gemini to open it again. (Error GS-203)'], true);
    const data = typeof DATA !== 'undefined' ? DATA : [];
    if (data.length) {
      if (fingerprint(JSON.stringify(data)) !== DSUM) {
        return showProblems(["Some scores didn't come through correctly, so nothing is shown. Please ask Gemini to open Grade Studio again, or paste your scores here. (Error GS-202)"]);
      }
      return loadClass([['Exam ID', 'Total'], ...data.map((r) => [String(r[0]), String(r[1])])], 'Your class');
    }
    // Scores the professor typed in the chat: the skill's Python prints them into TYPED with their
    // fingerprint (TSUM), and they are read here exactly like a paste. The fingerprint ignores
    // spacing only, so a changed ID or score is caught. Scores pasted into the app's own box skip this.
    const typed = typeof TYPED !== 'undefined' ? String(TYPED).trim() : '';
    if (typed) {
      if (typeof TSUM === 'undefined' || fingerprint(typedKey(typed)) !== TSUM) {
        return showProblems(["Some typed scores didn't come through correctly, so nothing is shown. Please paste your scores here, or ask Gemini to open Grade Studio again. (Error GS-204)"]);
      }
      $('#paste').value = typed;
      return loadClass(readPaste(typed), 'Typed in chat');
    }
    showView(false);
  }

  window.GradeStudio = { state, engine: GradeStudioEngine, input: GradeStudioInput, newScores };
  start();
})();
