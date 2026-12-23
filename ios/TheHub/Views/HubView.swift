import SwiftUI

/// Native Hub directory: Teams, Handbook, and People — no webview wrapper.
struct HubView: View {
    @EnvironmentObject var store: Store
    @State private var section: SectionKind = HubView.initialSection

    private static var initialSection: SectionKind {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if let idx = args.firstIndex(of: "--screenshot-club-section"), idx + 1 < args.count {
            switch args[idx + 1].lowercased() {
            case "handbook": return .handbook
            case "people": return .people
            default: return .teams
            }
        }
        #endif
        return .teams
    }
    @State private var query = ""

    enum SectionKind: String, CaseIterable, Identifiable {
        case teams = "Teams"
        case handbook = "Handbook"
        case people = "People"
        var id: String { rawValue }
    }

    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }

    private var filteredTeams: [HubTeam] {
        let all = store.feed?.teams ?? []
        guard !trimmedQuery.isEmpty else { return all }
        return all.filter {
            $0.name.lowercased().contains(trimmedQuery)
                || $0.meeting.lowercased().contains(trimmedQuery)
                || $0.members.contains { $0.name.lowercased().contains(trimmedQuery) }
        }
    }

    private var myTeams: [HubTeam] { filteredTeams.filter(\.is_member) }
    private var otherTeams: [HubTeam] { filteredTeams.filter { !$0.is_member } }

    private var groupedHandbook: [(String, [HubDoc])] {
        let docs = (store.feed?.handbook ?? []).filter { doc in
            guard !trimmedQuery.isEmpty else { return true }
            return doc.title.lowercased().contains(trimmedQuery)
                || doc.area.lowercased().contains(trimmedQuery)
                || doc.body.lowercased().contains(trimmedQuery)
        }
        var out: [(String, [HubDoc])] = []
        for doc in docs {
            if let idx = out.firstIndex(where: { $0.0 == doc.area }) {
                out[idx].1.append(doc)
            } else {
                out.append((doc.area, [doc]))
            }
        }
        return out
    }

    private var filteredPeople: [HubPerson] {
        let all = store.feed?.people ?? []
        guard !trimmedQuery.isEmpty else { return all }
        return all.filter {
            $0.name.lowercased().contains(trimmedQuery)
                || $0.title.lowercased().contains(trimmedQuery)
                || $0.major.lowercased().contains(trimmedQuery)
                || $0.teams.lowercased().contains(trimmedQuery)
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("Section", selection: $section) {
                    ForEach(SectionKind.allCases) { kind in
                        Text(kind.rawValue).tag(kind)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .background(Theme.bg)

                Group {
                    if store.feed == nil {
                        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        switch section {
                        case .teams:
                            teamsList
                        case .handbook:
                            handbookList
                        case .people:
                            peopleList
                        }
                    }
                }
            }
            .background(Theme.bg.ignoresSafeArea())
            .navigationTitle("Club")
            .searchable(text: $query, prompt: searchPrompt)
            .refreshable { await store.sync(announce: true) }
        }
    }

    private var searchPrompt: String {
        switch section {
        case .teams: return "Search teams or members"
        case .handbook: return "Search handbook"
        case .people: return "Search people, majors, or teams"
        }
    }

    @ViewBuilder
    private var teamsList: some View {
        if filteredTeams.isEmpty {
            Empty(title: "No teams found", text: trimmedQuery.isEmpty ? "Active club teams appear here." : "Try another search.")
        } else {
            List {
                if !myTeams.isEmpty {
                    Section(header: Text("My teams").foregroundStyle(Theme.accent)) {
                        ForEach(myTeams) { team in
                            NavigationLink {
                                TeamDetailView(team: team)
                            } label: {
                                TeamRow(team: team)
                            }
                            .listRowBackground(Theme.surface)
                        }
                    }
                }
                if !otherTeams.isEmpty {
                    Section(header: Text(myTeams.isEmpty ? "Teams" : "All teams").foregroundStyle(Theme.muted)) {
                        ForEach(otherTeams) { team in
                            NavigationLink {
                                TeamDetailView(team: team)
                            } label: {
                                TeamRow(team: team)
                            }
                            .listRowBackground(Theme.surface)
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
        }
    }

    @ViewBuilder
    private var handbookList: some View {
        if groupedHandbook.isEmpty {
            Empty(title: "No handbook pages", text: trimmedQuery.isEmpty ? "Club guides and policies appear here." : "Try another search.")
        } else {
            List {
                ForEach(groupedHandbook, id: \.0) { area, docs in
                    Section(header: Text(area).foregroundStyle(Theme.muted)) {
                        ForEach(docs) { doc in
                            NavigationLink {
                                HandbookDetailView(doc: doc)
                            } label: {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(doc.title)
                                        .font(.body.weight(.semibold))
                                        .foregroundStyle(Theme.fg)
                                        .multilineTextAlignment(.leading)
                                    if let preview = firstLine(doc.body) {
                                        Text(preview)
                                            .font(.footnote)
                                            .foregroundStyle(Theme.muted)
                                            .lineLimit(2)
                                    }
                                }
                                .padding(.vertical, 3)
                            }
                            .listRowBackground(Theme.surface)
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
        }
    }

    @ViewBuilder
    private var peopleList: some View {
        if filteredPeople.isEmpty {
            Empty(title: "No members found", text: trimmedQuery.isEmpty ? "The club roster appears here." : "Try another search.")
        } else {
            List {
                ForEach(filteredPeople) { person in
                    PersonRow(person: person)
                        .listRowBackground(Theme.surface)
                }
            }
            .scrollContentBackground(.hidden)
        }
    }

    private func firstLine(_ body: String) -> String? {
        for raw in body.split(separator: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("#") { continue }
            let clean = line
                .replacingOccurrences(of: "**", with: "")
                .replacingOccurrences(of: "__", with: "")
                .replacingOccurrences(of: "`", with: "")
            return clean.hasPrefix("- ") ? String(clean.dropFirst(2)) : clean
        }
        return nil
    }
}

private struct TeamRow: View {
    let team: HubTeam

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(team.name)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(Theme.fg)
                Spacer(minLength: 8)
                if team.open_tasks > 0 {
                    Text("\(team.open_tasks) open")
                        .font(.caption2.weight(.bold))
                        .padding(.horizontal, 7).padding(.vertical, 2)
                        .background(Theme.surface2, in: Capsule())
                        .foregroundStyle(Theme.muted)
                }
            }
            if !team.meeting.isEmpty {
                Label(team.meeting, systemImage: "calendar.badge.clock")
                    .font(.footnote)
                    .foregroundStyle(Theme.accent)
                    .lineLimit(2)
            }
            Text("\(team.members.count) \(team.members.count == 1 ? "member" : "members")")
                .font(.caption)
                .foregroundStyle(Theme.muted)
        }
        .padding(.vertical, 4)
    }
}

private struct TeamDetailView: View {
    @EnvironmentObject var store: Store
    let team: HubTeam

    private var teamDoc: HubDoc? {
        store.feed?.handbook.first { $0.title.caseInsensitiveCompare(team.name) == .orderedSame }
    }

    var body: some View {
        List {
            Section {
                if !team.meeting.isEmpty {
                    LabeledContent {
                        Text(team.meeting)
                            .foregroundStyle(Theme.fg)
                            .multilineTextAlignment(.trailing)
                    } label: {
                        Label("Meets", systemImage: "calendar")
                            .foregroundStyle(Theme.muted)
                    }
                    .listRowBackground(Theme.surface)
                }
                LabeledContent {
                    Text("\(team.open_tasks)")
                        .foregroundStyle(Theme.fg)
                } label: {
                    Label("Open tasks", systemImage: "checklist")
                        .foregroundStyle(Theme.muted)
                }
                .listRowBackground(Theme.surface)

                if let doc = teamDoc {
                    NavigationLink {
                        HandbookDetailView(doc: doc)
                    } label: {
                        Label("Read team guide", systemImage: "book.closed")
                            .foregroundStyle(Theme.accent)
                    }
                    .listRowBackground(Theme.surface)
                }
            }

            Section(header: Text("Members (\(team.members.count))").foregroundStyle(Theme.muted)) {
                if team.members.isEmpty {
                    Text("No members yet.")
                        .foregroundStyle(Theme.muted)
                        .listRowBackground(Theme.surface)
                } else {
                    ForEach(team.members) { member in
                        HStack {
                            Text(member.name)
                                .font(.body)
                                .foregroundStyle(Theme.fg)
                            Spacer(minLength: 8)
                            if member.role != "Member" {
                                Text(member.role)
                                    .font(.caption2.weight(.bold))
                                    .padding(.horizontal, 8).padding(.vertical, 3)
                                    .background(
                                        member.role == "Head" ? Theme.primary.opacity(0.28) : Theme.surface2,
                                        in: Capsule()
                                    )
                                    .foregroundStyle(member.role == "Head" ? Theme.accent : Theme.muted)
                            }
                        }
                        .listRowBackground(Theme.surface)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.bg.ignoresSafeArea())
        .navigationTitle(team.name)
        .navigationBarTitleDisplayMode(.large)
    }
}

private struct PersonRow: View {
    let person: HubPerson

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(person.name)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(Theme.fg)
                if person.role == "exec" || !person.title.isEmpty {
                    Text(person.title.isEmpty ? "Exec" : person.title)
                        .font(.caption2.weight(.bold))
                        .padding(.horizontal, 7).padding(.vertical, 2)
                        .background(Theme.primary.opacity(0.25), in: Capsule())
                        .foregroundStyle(Theme.accent)
                        .lineLimit(1)
                }
            }
            if !person.teams.isEmpty {
                Text(person.teams)
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
            }
            if !person.major.isEmpty {
                Text(person.major)
                    .font(.caption)
                    .foregroundStyle(Theme.muted.opacity(0.85))
            }
        }
        .padding(.vertical, 4)
    }
}

private struct HandbookDetailView: View {
    let doc: HubDoc

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text(doc.area)
                    .font(.footnote.weight(.bold))
                    .textCase(.uppercase)
                    .foregroundStyle(Theme.accent)
                MarkdownContentView(markdown: doc.body)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(20)
        }
        .background(Theme.bg.ignoresSafeArea())
        .navigationTitle(doc.title)
        .navigationBarTitleDisplayMode(.large)
    }
}

/// Lightweight native Markdown renderer for club handbook pages.
private struct MarkdownContentView: View {
    let markdown: String

    private enum Block {
        case heading(level: Int, text: String)
        case bullet(marker: String, text: String)
        case quote(text: String)
        case rule
        case paragraph(text: String)
    }

    private static func numberedItem(_ line: String) -> (String, String)? {
        guard let dot = line.firstIndex(of: "."), dot != line.startIndex else { return nil }
        let prefix = line[..<dot]
        guard prefix.allSatisfy(\.isNumber) else { return nil }
        let afterDot = line.index(after: dot)
        guard afterDot < line.endIndex, line[afterDot] == " " else { return nil }
        return (String(prefix) + ".", String(line[line.index(after: afterDot)...]))
    }

    private var blocks: [Block] {
        var result: [Block] = []
        var para: [String] = []
        func flush() {
            if !para.isEmpty {
                result.append(.paragraph(text: para.joined(separator: " ")))
                para.removeAll()
            }
        }
        for raw in markdown.components(separatedBy: .newlines) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty {
                flush()
            } else if line == "---" || line == "***" {
                flush()
                result.append(.rule)
            } else if line.hasPrefix("### ") {
                flush()
                result.append(.heading(level: 3, text: String(line.dropFirst(4))))
            } else if line.hasPrefix("## ") {
                flush()
                result.append(.heading(level: 2, text: String(line.dropFirst(3))))
            } else if line.hasPrefix("# ") {
                flush()
                result.append(.heading(level: 1, text: String(line.dropFirst(2))))
            } else if line.hasPrefix("- ") || line.hasPrefix("* ") {
                flush()
                result.append(.bullet(marker: "•", text: String(line.dropFirst(2))))
            } else if let (num, text) = Self.numberedItem(line) {
                flush()
                result.append(.bullet(marker: num, text: text))
            } else if line.hasPrefix("> ") {
                flush()
                result.append(.quote(text: String(line.dropFirst(2))))
            } else {
                para.append(line)
            }
        }
        flush()
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .heading(let level, let text):
                    inlineText(text)
                        .font(level == 1 ? .title2.weight(.bold) : level == 2 ? .title3.weight(.bold) : .headline)
                        .foregroundStyle(Theme.fg)
                        .padding(.top, 6)
                case .bullet(let marker, let text):
                    HStack(alignment: .top, spacing: 8) {
                        Text(marker)
                            .font(.body.weight(.bold))
                            .foregroundStyle(Theme.accent)
                        inlineText(text)
                            .font(.body)
                            .foregroundStyle(Theme.fg)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                case .quote(let text):
                    HStack(alignment: .top, spacing: 10) {
                        RoundedRectangle(cornerRadius: 2)
                            .fill(Theme.accent.opacity(0.6))
                            .frame(width: 3)
                        inlineText(text)
                            .font(.body)
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                case .rule:
                    Divider().overlay(Theme.line).padding(.vertical, 4)
                case .paragraph(let text):
                    inlineText(text)
                        .font(.body)
                        .foregroundStyle(Theme.fg)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .textSelection(.enabled)
    }

    private func inlineText(_ raw: String) -> Text {
        if let attr = try? AttributedString(markdown: raw, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
            return Text(attr)
        }
        return Text(raw)
    }
}
