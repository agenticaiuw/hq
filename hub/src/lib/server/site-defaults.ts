// Initial website copy defaults (generated from website/src/lib; edits happen in the Hub).
export default {
	club: {
		name: 'Agentic AI UW',
		shortName: 'Agentic AI',
		university: 'University of Wisconsin–Madison',
		founded: 2026,
		motto: 'The best way to predict the future is to create it.'
	},
	vision: {
		label: '{{motto}}',
		text: 'In {{club}}, we continue to experiment and build with Modern AI and Digital Agents to completely reimagine the way we interact with computers and do work.',
		sourceLabel: '',
		sourceHref: ''
	},
	stats: {
		items: [
			{ key: 'discord', n: 600, approx: true, label: 'Discord members', prose: 'members in its Discord' },
			{ key: 'mailing', n: 400, approx: true, label: 'on the mailing list', prose: 'people on its mailing list' },
			{ key: 'team', n: 80, approx: false, label: 'project team members', prose: 'members on its project teams' }
		]
	},
	press: {
		eyebrow: 'Featured in',
		name: 'The Daily Cardinal',
		headline: 'Agentic AI UW brings the next step in artificial intelligence to campus',
		credit: 'Campus reporting',
		date: '2026-09-03',
		href: 'https://www.dailycardinal.com/article/2026/09/agentic-ai-uw-brings-next-step-in-artificial-intelligence-to-uw-madison',
		cta: 'Read the article'
	},
	reasons: { heading: '', items: [] },
	board: {
		heading: 'Meet the founding board',
		members: [
			{ name: 'Evan Liu', title: 'Founder and President', leads: 'Hardware', subteam: 'hardware', linkedin: 'https://www.linkedin.com/in/evan1liu/', officeHours: 'https://cal.com/evan-liu-u8mnsi/evan-s-office-hours?overlayCalendar=true', photo: '', blurb: '' },
			{ name: 'Joslyn DeGuzman', title: 'Vice President', leads: 'Product Design', subteam: 'design', linkedin: 'https://www.linkedin.com/in/joslyn-deguzman/', officeHours: 'https://cal.com/joslyn-deguzman-thpsg1/15min?overlayCalendar=true&date=2026-09-23', photo: '', blurb: '' },
			{ name: 'Ryan Khalili', title: 'Founding Member', leads: 'Research', subteam: 'research', linkedin: 'https://www.linkedin.com/in/ryan-khalili/', officeHours: 'https://cal.com/ryan-khalili2/30min?overlayCalendar=true', photo: '', blurb: '' },
			{ name: 'Anand Indukuri', title: 'Founding Member', leads: 'Cloud', subteam: 'cloud', linkedin: 'https://www.linkedin.com/in/anandindukuri/', officeHours: 'https://cal.com/anand-indukuri-rbwhoj/cloud-team-office-hours?overlayCalendar=true', photo: '', blurb: '' },
			{ name: 'Ife Solarin', title: 'Founding Member', leads: 'Automation', subteam: 'automation', linkedin: 'https://www.linkedin.com/in/ifesol/', officeHours: 'https://cal.com/ife-solarin-j1xfse/office-hours?overlayCalendar=true', photo: '', blurb: '' },
			{ name: 'Bala Shukla', title: 'Founding Member', leads: 'Automation', subteam: 'automation', linkedin: 'https://www.linkedin.com/in/bala-shukla/', officeHours: 'https://cal.com/bala-shukla-z5su5x/15min?overlayCalendar=true', photo: '', blurb: '' },
			{ name: 'Zahra Moosani', title: 'Founding Member', leads: 'Business', subteam: 'business', linkedin: 'https://www.linkedin.com/in/zahramoosani/', officeHours: 'https://calendly.com/zahrazmoosani/30min', photo: '', blurb: '' }
		]
	},
	project: {
		eyebrow: 'The club project',
		title: 'Hive',
		goal: 'Have agents that can do **all the tasks a person can do digitally**, with access to **all of their data** on **all their devices**, as if **another you** (or several of you) **is doing the work**.',
		semesterLabel: 'By the end of this semester',
		semester: [
			'One codebase for all of Hive: the desktop app, mobile app, browser extensions and cloud server.',
			'A website where anyone can download Hive for their computer, phone and browser.',
			'A working first version with the basic pieces in place, ready to build on next semester.'
		],
		repoCta: 'See the code on GitHub',
		repoHref: 'https://github.com/agenticaiuw/hive'
	},
	teams: {
		label: 'Teams',
		heading: 'The teams building Hive',
		lede: '',
		goalsLabel: 'Goals this semester',
		codeLabel: 'Code',
		items: [
			{ k: 'hardware', name: 'Hardware Team', short: 'Hardware', team: 2, line: 'Build a screenless wearable device as a much more convenient physical form of interacting with agents', goals: [], code: ['hardware'] },
			{
				k: 'automation', name: 'Automation Team', short: 'Automation', team: 9, line: '', code: ['automation'],
				goals: [
					'A desktop app for Mac and Windows that can use the keyboard and mouse the way you would.',
					'A mobile app for iPhone that can tap, swipe and read the screen.',
					'Extensions for Chrome and Safari, so agents can work in the browser you already use.'
				]
			},
			{
				k: 'cloud', name: 'Cloud Team', short: 'Cloud', team: 3, line: '', code: ['cloud'],
				goals: [
					'A server that connects the desktop app, the mobile app and the browser extensions.',
					'Agents that run on their own computer in the cloud and connect to the other services you use.',
					'Storage for each agent’s tools, memories and past sessions, and quick ways to search it.'
				]
			},
			{
				k: 'research', name: 'Research Team', short: 'Research', team: 6, line: '', code: ['research'],
				goals: [
					'Hive’s overall design, planned with the Cloud team so no one builds the same thing twice.',
					'How an agent decides what to keep in mind and what to set aside while it works.',
					'AI models running on club hardware that every member can use in their own projects.'
				]
			},
			{
				k: 'design', name: 'Product Design Team', short: 'Design', team: 7, line: '', code: ['product-design'],
				goals: [
					'The design of the desktop app, the mobile app and the browser extensions.',
					'Dashboards that show what your agents are doing, what they’ve done and the files they’ve saved.',
					'Using Hive for their own work and telling the other teams what it can’t do yet.'
				]
			},
			{ k: 'business', name: 'Business Team', short: 'Business', team: 8, line: '', goals: [], code: ['https://github.com/agenticaiuw/hq'] }
		]
	},
	events: {
		heading: 'Events',
		lede: 'Meetings, workshops, speaker events and socials.',
		upcomingLabel: 'Upcoming',
		pastLabel: 'Past',
		empty: 'Nothing is scheduled right now. New events are announced in the Discord first.',
		discordCta: 'Join the Discord',
		recurring: [
			{ name: 'Sunday Communal Hours', kind: 'Weekly', cadence: 'Every Sunday', time: '11:30 AM to 7:30 PM', location: 'Wisconsin Entrepreneurship Hub, 2nd floor (1403 University Ave)', body: '' }
		],
		items: [
			{ date: '2026-09-09', dateEnd: '2026-09-10', time: '5 to 8 PM', kind: 'Fair', name: 'Fall 2026 Student Organization Fair', location: 'Kohl Center', body: '' },
			{ date: '2026-09-15', dateEnd: '', time: '6 to 7:30 PM', kind: 'Fair', name: 'CAI Student Organization Fair', location: 'Morgridge Hall', body: '' },
			{ date: '2026-09-16', dateEnd: '', time: '', kind: 'Kickoff', name: 'Fall kickoff meeting', location: '', body: '' }
		]
	},
	join: {
		heading: 'Join any time of year.',
		lede: 'Start with our Discord, then book office hours with the head of the team you want to join. There’s no application, no cutoff and no recruiting season.',
		officeHoursHeading: 'Book office hours with a team head',
		officeHoursCta: 'Book office hours',
		discordLabel: 'Our official channel of communication',
		discordTitle: 'Join our Discord',
		discordBody: 'Meetings, events and club news are shared on Discord, and it’s where members talk and ask questions every day.',
		discordCta: 'Join Discord',
		discordHref: '{{social:Discord}}',
		eligibility: 'Every major and experience level is welcome. You can join without prior AI experience.',
		faqHeading: '',
		faq: []
	},
	partners: {
		heading: 'Partner with us',
		lede: 'Sponsor the club, bring us a real problem or speak to our members.',
		ways: [],
		supportersHeading: 'Supported by',
		supporters: [
			{ name: 'UW–Madison College of Computing & Artificial Intelligence (CAI)', role: 'Compute hardware', body: '' },
			{ name: 'UW–Madison Computer Sciences Advising', role: 'Student organization funding', body: '' }
		],
		contactTitle: 'Email us and we’ll get back to you'
	},
	links: {
		social: [
			{ name: 'Discord', href: 'https://discord.gg/qQwy2K4vW' },
			{ name: 'Instagram', href: 'https://www.instagram.com/agenticaiuw/' },
			{ name: 'LinkedIn', href: 'https://www.linkedin.com/company/agenticaiuw/' },
			{ name: 'X', href: 'https://x.com/AgenticAIUW' }
		],
		contactHeading: 'Contact',
		contactLede: 'Reach out with questions about the club, collaborations or speaking.',
		email: 'team@agenticaiuw.com',
		newsletterHeading: 'Newsletter',
		newsletterPlaceholder: 'Your email',
		newsletterButton: 'Subscribe',
		newsletterDone: 'You’re subscribed.',
		newsletterError: 'That didn’t go through. Try again.',
		hubLabel: 'Member hub',
		hubHref: 'https://hub.agenticaiuw.com/',
		hubBlurb: 'Where members track the project’s tasks. Sign-in required.'
	},
	pages: {
		home: { title: '{{club}} · UW–Madison', blurb: '{{motto}}' },
		hive: { title: 'Hive · {{club}}', blurb: 'The project the whole club builds together' },
		teams: { title: 'Teams · {{club}}', blurb: 'Who heads each team and what it is working on' },
		events: { title: 'Events · {{club}}', blurb: 'Meetings, workshops, speaker events and socials' },
		partners: { title: 'Partner with us · {{club}}', blurb: 'For sponsors, companies and faculty' },
		join: { title: 'How to join · {{club}}' }
	}
};
