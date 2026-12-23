// Linux/WSL transport probe. Fixed JSON fixtures keep it independent of the host's JSON library.
#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <string_view>
#include <sys/wait.h>
#include <unistd.h>

static bool send_line(int fd, std::string_view line) {
    while (!line.empty()) {
        const auto written = write(fd, line.data(), line.size());
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) return false;
        line.remove_prefix(static_cast<std::size_t>(written));
    }
    return true;
}

int main(int argc, char **argv) {
    const char *script = argc > 1 ? argv[1] : "bin/bridge/bridge.js";
    int input[2], output[2];
    if (pipe(input) || pipe(output)) {
        std::perror("pipe");
        return 1;
    }
    const auto pid = fork();
    if (pid < 0) {
        std::perror("fork");
        return 1;
    }
    if (pid == 0) {
        if (dup2(input[0], STDIN_FILENO) < 0 || dup2(output[1], STDOUT_FILENO) < 0) _exit(126);
        for (int fd : {input[0], input[1], output[0], output[1]}) {
            if (fd > STDERR_FILENO) close(fd);
        }
        execlp("node", "node", script, static_cast<char *>(nullptr));
        _exit(127);
    }

    close(input[0]);
    close(output[1]);
    std::signal(SIGPIPE, SIG_IGN);
    FILE *responses = fdopen(output[0], "r");
    char *line = nullptr;
    std::size_t capacity = 0;
    bool ok = responses != nullptr;
    for (auto request : {
        R"({"id":"1","method":"hello"})",
        R"({"id":"2","method":"models","params":{"provider":"deepseek"}})",
        R"({"id":"3","method":"models","params":{"provider":"openai"}})"
    }) {
        if (!ok || !send_line(input[1], request) || !send_line(input[1], "\n") ||
            getline(&line, &capacity, responses) < 0) {
            ok = false;
            break;
        }
        std::fputs(line, stdout);
    }
    close(input[1]);  // EOF asks the bridge to finish and exit.
    if (responses) std::fclose(responses);
    else close(output[0]);
    std::free(line);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return 1;
    }
    return ok && WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : 1;
}
