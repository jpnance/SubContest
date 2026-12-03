var dotenv = require('dotenv').config({ path: __dirname + '/../.env' });

var request = require('superagent');
var pdf = require('pdf-parse');
var cheerio = require('cheerio');

var Game = require('../models/Game');
var notifications = require('../helpers/notifications');

var mongoose = require('mongoose');
mongoose.connect(process.env.MONGODB_URI);

var WESTGATE_SEASON = 2026;
var WESTGATE_INIT_DATE = { 2026: new Date(2026, 8, 9, 17, 0, 0) };
var WESTGATE_URL_FMT_WEEK =
	'https://www.westgateresorts.com/supercontest/download/2026%20SUPERCONTEST%20GAME%20SHEET%20WEEK%20{}.pdf?contest=/2026/SuperContest/Card';
var WESTGATE_URL_FMT_WK =
	'https://www.westgateresorts.com/supercontest/download/2026%20SUPERCONTEST%20GAME%20SHEET%20WK%20{}.pdf?contest=/2026/SuperContest/Card';
var WESTGATE_URL_FMT_PLAIN =
	'https://www.westgateresorts.com/supercontest/download/2026%20SUPERCONTEST%20GAME%20SHEET%20{}.pdf?contest=/2026/SuperContest/Card';
var WESTGATE_CARD_URL =
	'https://www.westgateresorts.com/hotels/nevada/las-vegas/westgate-las-vegas-resort-casino/casino/2026-supercontest-card/';
var WESTGATE_CARD_URL_FMT = 'https://www.westgateresorts.com{}';
// WEEK 4, WK 10, or plain 11 — Westgate is inconsistent
var WESTGATE_GAME_SHEET_HREF_RE = /GAME\s+SHEET\s+(?:(?:WEEK|WK)\s+)?(\d+)\.pdf/i;

var westgateTeamNames = new Set([
	'49ERS',
	'BEARS',
	'BENGALS',
	'BILLS',
	'BRONCOS',
	'BROWNS',
	'BUCCANEERS',
	'CARDINALS',
	'CHARGERS',
	'CHIEFS',
	'COLTS',
	'COMMANDERS',
	'COWBOYS',
	'DOLPHINS',
	'EAGLES',
	'FALCONS',
	'GIANTS',
	'JAGUARS',
	'JETS',
	'LIONS',
	'PACKERS',
	'PANTHERS',
	'PATRIOTS',
	'RAIDERS',
	'RAMS',
	'RAVENS',
	'SAINTS',
	'SEAHAWKS',
	'STEELERS',
	'TEXANS',
	'TITANS',
	'VIKINGS'
]);

var westgateTeamNameFixes = {
	'49\'ERS': '49ERS',
	BUCCANERS: 'BUCCANEERS',
	BELGALS: 'BENGALS',
	COMANDERS: 'COMMANDERS'
};

var teamAbbreviationOverrides = {
	WSH: 'WAS'
};

var teamNameToAbbreviation = {
	'49ERS': 'SF',
	BEARS: 'CHI',
	BENGALS: 'CIN',
	BILLS: 'BUF',
	BRONCOS: 'DEN',
	BROWNS: 'CLE',
	BUCCANEERS: 'TB',
	CARDINALS: 'ARI',
	CHARGERS: 'LAC',
	CHIEFS: 'KC',
	COLTS: 'IND',
	COMMANDERS: 'WAS',
	COWBOYS: 'DAL',
	DOLPHINS: 'MIA',
	EAGLES: 'PHI',
	FALCONS: 'ATL',
	GIANTS: 'NYG',
	JAGUARS: 'JAX',
	JETS: 'NYJ',
	LIONS: 'DET',
	PACKERS: 'GB',
	PANTHERS: 'CAR',
	PATRIOTS: 'NE',
	RAIDERS: 'LV',
	RAMS: 'LAR',
	RAVENS: 'BAL',
	SAINTS: 'NO',
	SEAHAWKS: 'SEA',
	STEELERS: 'PIT',
	TEXANS: 'HOU',
	TITANS: 'TEN',
	VIKINGS: 'MIN'
};

function westgateWeek(date) {
	date = date || new Date();
	var init = WESTGATE_INIT_DATE[WESTGATE_SEASON];
	var days = Math.floor((date - init) / (24 * 60 * 60 * 1000));
	return Math.max(Math.min(Math.floor(days / 7), 17), 0) + 1;
}

function westgateProcessTeamName(name) {
	return westgateTeamNameFixes[name] || name;
}

function westgateParseTeamChunk(chunk) {
	var starred = chunk.endsWith('*');
	for (var len = 2; len >= 1; len--) {
		if (chunk.length <= len) {
			continue;
		}
		var num = chunk.slice(0, len);
		if (!/^\d+$/.test(num)) {
			continue;
		}
		var n = parseInt(num, 10);
		if (n < 1 || n > 32) {
			continue;
		}
		var rest = chunk.slice(len);
		if (starred) {
			rest = rest.slice(0, -1);
		}
		rest = westgateProcessTeamName(rest);
		if (westgateTeamNames.has(rest)) {
			return { num: n, team: rest };
		}
	}
	return null;
}

function westgateParseGameLine(line) {
	var spreadMatch = line.match(/(\+?\d+(?:\.5)?|PK)$/);
	if (!spreadMatch) {
		return null;
	}
	var lineSpread = spreadMatch[1];
	var body = line.slice(0, -spreadMatch[0].length);
	var timeMatch = body.match(/(\d{1,2}:\d{2}\s*(?:AM|PM))/i);
	if (!timeMatch) {
		return null;
	}
	var idx = body.indexOf(timeMatch[0]);
	var left = body.slice(0, idx).trim();
	var right = body.slice(idx + timeMatch[0].length).trim();
	var t1 = westgateParseTeamChunk(left);
	var t2 = westgateParseTeamChunk(right);
	if (!t1 || !t2) {
		return null;
	}
	return {
		favorite: t1.team,
		underdog: t2.team,
		line: lineSpread
	};
}

function westgateParseCardPdf(buffer) {
	return pdf(buffer).then(function (result) {
		var output = [];
		result.text.split('\n').forEach(function (line) {
			var game = westgateParseGameLine(line.trim());
			if (game) {
				output.push(game);
			}
		});
		if (output.length === 0) {
			throw new Error('No games parsed from Westgate PDF');
		}
		return output;
	});
}

function westgatePdfUrlCandidates(week) {
	return [
		WESTGATE_URL_FMT_WEEK.replace('{}', week),
		WESTGATE_URL_FMT_WK.replace('{}', week),
		WESTGATE_URL_FMT_PLAIN.replace('{}', week)
	];
}

function westgateAbsoluteUrl(href) {
	if (/^https?:\/\//i.test(href)) {
		return href;
	}
	if (href.charAt(0) === '/') {
		return WESTGATE_CARD_URL_FMT.replace('{}', href);
	}
	return WESTGATE_CARD_URL_FMT.replace('{}', '/' + href);
}

function westgateListGameSheetLinks(html) {
	var $ = cheerio.load(html);
	var byWeek = {};

	$('a[href]').each(function (_, el) {
		var href = $(el).attr('href');
		if (!href) {
			return;
		}
		var match = href.match(WESTGATE_GAME_SHEET_HREF_RE);
		if (!match) {
			return;
		}
		var sheetWeek = parseInt(match[1], 10);
		byWeek[sheetWeek] = {
			week: sheetWeek,
			href: westgateAbsoluteUrl(href)
		};
	});

	return Object.keys(byWeek)
		.map(function (key) {
			return byWeek[key];
		})
		.sort(function (a, b) {
			return a.week - b.week;
		});
}

function westgateDownloadPdf(url) {
	return request.get(url).buffer(true).then(function (res) {
		if (res.status !== 200) {
			throw new Error('Failed to download Westgate PDF (HTTP ' + res.status + ')');
		}
		return res.body;
	});
}

function westgateTryPdfUrl(pdfUrl) {
	return request
		.get(pdfUrl)
		.buffer(true)
		.ok(function (res) {
			return res.status < 500;
		})
		.then(function (res) {
			if (res.status === 200) {
				return { published: true, buffer: res.body, url: pdfUrl };
			}
			return null;
		});
}

function westgateFetchPdfFromCardPage(targetWeek) {
	return request.get(WESTGATE_CARD_URL).then(function (cardRes) {
		var links = westgateListGameSheetLinks(cardRes.text);
		var picked = links.find(function (link) {
			return link.week === targetWeek;
		});
		if (!picked) {
			return { published: false, week: targetWeek };
		}
		var candidateUrls = westgatePdfUrlCandidates(targetWeek).concat([picked.href]);
		var seen = {};
		var tryUrls = candidateUrls.filter(function (url) {
			if (seen[url]) {
				return false;
			}
			seen[url] = true;
			return true;
		});

		function tryNext(index) {
			if (index >= tryUrls.length) {
				return { published: false, week: targetWeek };
			}
			return westgateDownloadPdf(tryUrls[index])
				.then(function (buffer) {
					return { published: true, buffer: buffer, url: tryUrls[index], week: targetWeek };
				})
				.catch(function () {
					return tryNext(index + 1);
				});
		}

		return tryNext(0);
	});
}

function westgateFetchPdf(targetWeek) {
	var candidates = westgatePdfUrlCandidates(targetWeek);

	function tryCandidates(index) {
		if (index >= candidates.length) {
			return westgateFetchPdfFromCardPage(targetWeek);
		}
		return westgateTryPdfUrl(candidates[index]).then(function (result) {
			if (result) {
				return {
					published: true,
					buffer: result.buffer,
					url: result.url,
					week: targetWeek
				};
			}
			return tryCandidates(index + 1);
		});
	}

	return tryCandidates(0);
}

function fetchWestgateCard(date) {
	var targetWeek = westgateWeek(date);
	return westgateFetchPdf(targetWeek).then(function (pdfResult) {
		if (!pdfResult.published) {
			return {
				notPublished: true,
				targetWeek: targetWeek,
				season: WESTGATE_SEASON
			};
		}
		return westgateParseCardPdf(pdfResult.buffer).then(function (data) {
			return {
				notPublished: false,
				data: data,
				week: pdfResult.week,
				season: WESTGATE_SEASON,
				url: pdfResult.url
			};
		});
	});
}

var dryRun = !process.argv.includes('update');

function westgateMatchupKey(favoriteAbbrev, underdogAbbrev) {
	return favoriteAbbrev + '-' + underdogAbbrev;
}

function westgateGameQuery(season, week, footballGame) {
	return {
		season: season,
		week: week,

		'$or': [
			{
				'$and': [
					{ 'awayTeam.abbreviation': footballGame.favorite, 'homeTeam.abbreviation': footballGame.underdog }
				]
			},
			{
				'$and': [
					{ 'awayTeam.abbreviation': footballGame.underdog, 'homeTeam.abbreviation': footballGame.favorite }
				]
			}
		]
	};
}

function gameHasLine(game) {
	return game.line !== undefined && game.line !== null;
}

function buildConfidentWestgateGames(westgateData, problems, scheduledGameCount, checkIntegrity) {
	if (checkIntegrity) {
		if (scheduledGameCount === 0) {
			problems.push(
				'No games in Mongo for season ' +
					westgateData.season +
					' week ' +
					westgateData.week +
					' — load the NFL schedule before comparing lines'
			);
		} else if (westgateData.data.length !== scheduledGameCount) {
			problems.push(
				'PDF parser got ' +
					westgateData.data.length +
					' games, expected ' +
					scheduledGameCount +
					' per Mongo schedule — open Sheet URL below and compare; pdf-parse layout may have changed or schedule may be off'
			);
		}
	}

	var confidentGames = [];
	var seenMatchups = {};

	westgateData.data.forEach(function (footballGame) {
		if (!teamNameToAbbreviation[footballGame.favorite]) {
			if (checkIntegrity) {
				problems.push(
					'PDF favorite "' +
						footballGame.favorite +
						'" has no abbrev — add to teamNameToAbbreviation in bin/lines.js'
				);
			}
			return;
		}
		if (!teamNameToAbbreviation[footballGame.underdog]) {
			if (checkIntegrity) {
				problems.push(
					'PDF underdog "' +
						footballGame.underdog +
						'" has no abbrev — add to teamNameToAbbreviation in bin/lines.js'
				);
			}
			return;
		}

		var favorite = teamNameToAbbreviation[footballGame.favorite];
		var underdog = teamNameToAbbreviation[footballGame.underdog];
		var matchupId = [favorite, underdog].sort().join('-');
		if (seenMatchups[matchupId]) {
			if (checkIntegrity) {
				problems.push('Duplicate matchup on Westgate card: ' + footballGame.favorite + ' / ' + footballGame.underdog);
			}
			return;
		}
		seenMatchups[matchupId] = true;

		var line = footballGame.line == 'PK' ? 0 : parseFloat(footballGame.line).toFixed(1);
		confidentGames.push({
			favorite: favorite,
			underdog: underdog,
			line: line,
			displayKey: westgateMatchupKey(favorite, underdog)
		});
	});

	return confidentGames;
}

function gameDisplayKey(game) {
	return game.awayTeam.abbreviation + '@' + game.homeTeam.abbreviation;
}

// Coinflipper only when Mongo still needs a human fix. Parser/schedule drift with all lines set is log-only.
function alertableProblems(problems, scheduledGameCount, stillMissingCount) {
	if (stillMissingCount > 0 || scheduledGameCount === 0) {
		return problems;
	}
	return [];
}

function sendLinesAlert(problems, context) {
	if (problems.length === 0) {
		return Promise.resolve(false);
	}

	problems.forEach(function (problem) {
		console.error('[lines] ' + problem);
	});

	var lines = [];
	lines.push('SubContest lines — manual fix needed');
	lines.push('Season ' + context.season + ' · Westgate sheet week ' + context.sheetWeek);

	var appliedLabel = context.updateMode ? 'Wrote lines for' : 'Would write lines for';
	lines.push(
		appliedLabel +
			' ' +
			context.linesApplied +
			' game(s) · ' +
			context.confidentCount +
			'/' +
			context.scheduledGameCount +
			' confident from PDF (' +
			context.parsedCount +
			' parsed)'
	);

	if (context.url) {
		lines.push('Sheet: ' + context.url);
	}
	lines.push('Card page: ' + WESTGATE_CARD_URL);
	lines.push('');
	lines.push('Issues:');

	problems.slice(0, 8).forEach(function (problem) {
		lines.push('• ' + problem);
	});
	if (problems.length > 8) {
		lines.push('• ... and ' + (problems.length - 8) + ' more (see cron logs)');
	}

	lines.push('');
	lines.push('Next: run `runt lines` on prod, fix bin/lines.js or week ' + context.sheetWeek + ' schedule in Mongo');

	var message = lines.join('\n');

	return notifications.coinflipperAlert(message, { priority: 'high' }).then(function () {
		return true;
	});
}

function sendPdfNotFoundAlert(targetWeek, season, missingLineCount) {
	var message = [
		'SubContest lines — Westgate week ' + targetWeek + ' PDF not found',
		'Season ' + season + ' · calendar week ' + targetWeek,
		missingLineCount +
			' game(s) in Mongo still have no line; tried WEEK / WK / plain "GAME SHEET ' +
			targetWeek +
			'.pdf" URLs and the card page.',
		'Card page: ' + WESTGATE_CARD_URL,
		'',
		'Next: confirm the sheet is up on Westgate, then run `runt lines update` (or fix bin/lines.js if the filename pattern changed again).'
	].join('\n');

	return notifications.coinflipperAlert(message, { priority: 'high' }).then(function () {
		return true;
	});
}

fetchWestgateCard()
	.then(function (westgateData) {
		if (westgateData.notPublished) {
			var targetWeek = westgateData.targetWeek;
			var season = westgateData.season;
			console.log(
				'Westgate week ' + targetWeek + ' PDF not found (direct URLs + card page); skipping line apply.'
			);

			return Game.countDocuments({
				season: season,
				week: targetWeek,
				line: { '$exists': false }
			}).then(function (missingLineCount) {
				if (dryRun) {
					if (missingLineCount > 0) {
						console.log(
							missingLineCount +
								' game(s) for week ' +
								targetWeek +
								' still need lines; update mode would coinflipper.'
						);
					}
					return false;
				}

				if (missingLineCount === 0) {
					console.log(
						'[lines] No Mongo games missing lines for week ' +
							targetWeek +
							'; not alerting on missing PDF.'
					);
					return false;
				}

				return sendPdfNotFoundAlert(targetWeek, season, missingLineCount);
			});
		}

		var season = westgateData.season;
		var week = westgateData.week;
		var problems = [];

		var checkIntegrity = !dryRun;

		return Game.countDocuments({ season: season, week: week }).then(function (scheduledGameCount) {
		var confidentGames = buildConfidentWestgateGames(
			westgateData,
			problems,
			scheduledGameCount,
			checkIntegrity
		);
		var lineLookup = {};

		if (dryRun) {
			console.log(
				'Westgate card: season ' +
					season +
					', week ' +
					week +
					' (' +
					westgateData.data.length +
					' parsed, ' +
					confidentGames.length +
					' confident)'
			);
		}

		confidentGames.forEach(function (footballGame) {
			lineLookup[westgateMatchupKey(footballGame.favorite, footballGame.underdog)] = 1 * footballGame.line;
			lineLookup[westgateMatchupKey(footballGame.underdog, footballGame.favorite)] = -1 * footballGame.line;

			if (dryRun) {
				console.log('  ' + footballGame.displayKey, footballGame.line);
			}
		});

		var gamePromises = confidentGames.map(function (footballGame) {
			return Game.findOne(westgateGameQuery(season, week, footballGame)).then(function (game) {
				return { game: game, footballGame: footballGame };
			});
		});

		return Promise.all(gamePromises).then(function (results) {
			var linePromises = [];
			var pendingMongoUpdates = 0;

			results.forEach(function (result) {
				if (!result.game) {
					if (checkIntegrity) {
						problems.push(
							'Westgate has ' +
								result.footballGame.displayKey +
								' but no season ' +
								season +
								' week ' +
								week +
								' Game in Mongo — fix schedule or abbreviations'
						);
					}
					return;
				}

				if (gameHasLine(result.game)) {
					return;
				}

				var lineLookupKey =
					result.game.awayTeam.abbreviation + '-' + result.game.homeTeam.abbreviation;
				result.game.line = lineLookup[lineLookupKey];
				pendingMongoUpdates++;

				if (process.argv.includes('update')) {
					linePromises.push(result.game.save());
				}
			});

			return Promise.all(linePromises).then(function () {
				if (dryRun) {
					if (pendingMongoUpdates === 0) {
						console.log('No games in MongoDB for week ' + week + ' are missing a line.');
					} else {
						console.log(
							pendingMongoUpdates +
								' game(s) in MongoDB would get a line (run `runt lines update` to save).'
						);
					}
					return false;
				}

				return Game.find({
					season: season,
					week: week,
					line: { '$exists': false }
				}).then(function (stillMissing) {
					if (stillMissing.length > 0) {
						var missingKeys = stillMissing.map(gameDisplayKey);
						var missingDetail =
							missingKeys.length <= 6
								? missingKeys.join(', ')
								: missingKeys.slice(0, 5).join(', ') + ', +' + (missingKeys.length - 5) + ' more';
						problems.push(
							stillMissing.length +
								' Mongo game(s) for week ' +
								week +
								' still have no line: ' +
								missingDetail
						);
					}

					var toAlert = alertableProblems(problems, scheduledGameCount, stillMissing.length);
					if (toAlert.length === 0 && problems.length > 0) {
						problems.forEach(function (problem) {
							console.error('[lines] ' + problem);
						});
						console.log(
							'[lines] Week ' +
								week +
								' has lines on all ' +
								scheduledGameCount +
								' scheduled game(s); skipping coinflipper for ' +
								problems.length +
								' parser/integrity note(s).'
						);
					}

					return sendLinesAlert(toAlert, {
						season: season,
						sheetWeek: week,
						url: westgateData.url,
						confidentCount: confidentGames.length,
						parsedCount: westgateData.data.length,
						scheduledGameCount: scheduledGameCount,
						linesApplied: pendingMongoUpdates,
						updateMode: true
					}).then(function (hadProblems) {
						return hadProblems;
					});
				});
			});
		});
		});
	})
	.catch(function (error) {
		console.log(error);
		var notify = dryRun
			? Promise.resolve()
			: notifications.coinflipperAlert(
					'SubContest lines — script failed before applying lines\n\n' +
						'• ' +
						error.message +
						'\n\n' +
						'Next: run `runt lines` on prod and check Westgate PDF / bin/lines.js parser',
					{ priority: 'urgent' }
				);
		return notify.finally(function () {
			mongoose.disconnect();
			process.exit(1);
		});
	})
	.then(function (hadProblems) {
		mongoose.disconnect();
		if (hadProblems) {
			process.exit(1);
		}
	});
